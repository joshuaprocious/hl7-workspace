import { db } from "./db.ts";

const builtInFields = [
  { key: "key", label: "Issue key" },
  { key: "title", label: "Title" },
  { key: "body", label: "Description" },
  { key: "status", label: "Status" },
  { key: "type", label: "Issue type" },
] as const;

const defaultMappings = new Map([
  ["summary", "title"], ["description", "body"], ["status", "status"], ["issuetype", "type"], ["key", "key"],
]);

export async function prepareIssueFields() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS issue_custom_fields (
      key text PRIMARY KEY,
      label text NOT NULL,
      schema jsonb
    );
    CREATE TABLE IF NOT EXISTS jira_field_mappings (
      source_instance text NOT NULL,
      project text NOT NULL,
      source_field text NOT NULL,
      target text NOT NULL,
      PRIMARY KEY (source_instance, project, source_field)
    )
  `);
}

export async function issueRecord(id: string) {
  const { rows: [issue] } = await db.query(`
    SELECT 'local:' || key AS id, key, title, status, '' AS body, space_key AS scope,
      NULL::text AS source_instance, '{}'::jsonb AS metadata FROM issues WHERE 'local:' || key = $1
    UNION ALL
    SELECT 'jira:' || source_instance || ':' || upstream_id, record_key, title, status,
      body, scope, source_instance, metadata FROM imported_records
    WHERE source = 'jira' AND 'jira:' || source_instance || ':' || upstream_id = $1
  `, [id]);
  return issue ?? null;
}

function sourceFields(issue: Awaited<ReturnType<typeof issueRecord>>) {
  const metadata = issue.metadata.jira ?? {};
  const values = metadata.values ?? {};
  const definitions = metadata.editFields ?? {};
  const creation = metadata.createFields ?? {};
  return [...new Set([...Object.keys(values), ...Object.keys(definitions), ...Object.keys(creation), ...defaultMappings.keys()])].map(key => ({
    key, label: definitions[key]?.label ?? creation[key]?.label ?? metadata.names?.[key] ?? key,
    requiredOnEdit: definitions[key]?.required ?? null,
    requiredOnCreate: creation[key]?.required ?? null,
    schema: definitions[key]?.schema ?? creation[key]?.schema ?? metadata.schemas?.[key] ?? null,
    value: key === "key" ? issue.key : values[key] ?? null,
  }));
}

export async function issueFields(issue: Awaited<ReturnType<typeof issueRecord>>) {
  const [{ rows: mappings }, { rows: custom }] = await Promise.all([
    db.query("SELECT source_field, target FROM jira_field_mappings WHERE source_instance = $1 AND project = $2", [issue.source_instance, issue.scope]),
    db.query("SELECT key, label, schema FROM issue_custom_fields ORDER BY label, key"),
  ]);
  const targets = new Map(defaultMappings);
  for (const { source_field, target } of mappings) targets.set(source_field, target);
  return {
    editMetadata: issue.metadata.jira?.editMetadata ?? "unknown",
    createMetadata: Boolean(issue.metadata.jira?.createFields),
    targets: [...builtInFields, ...custom],
    fields: sourceFields(issue).map(field => ({ ...field, mappedTo: targets.get(field.key) || null })),
  };
}

export async function updateIssueMapping(issue: Awaited<ReturnType<typeof issueRecord>>, sourceField: string, target: string, newLabel: string) {
  const field = sourceFields(issue).find(candidate => candidate.key === sourceField);
  if (!field) return false;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [issue.source_instance + ":" + issue.scope]);
    if (newLabel) {
      const result = await client.query(
        "INSERT INTO issue_custom_fields (key, label, schema) VALUES ('custom:' || gen_random_uuid()::text, $1, $2::jsonb) RETURNING key",
        [newLabel, field.schema === null ? null : JSON.stringify(field.schema)],
      );
      target = result.rows[0].key;
    }
    if (target && !builtInFields.some(field => field.key === target)) {
      const custom = await client.query("SELECT 1 FROM issue_custom_fields WHERE key = $1", [target]);
      if (!custom.rowCount) { await client.query("ROLLBACK"); return false; }
    }
    if (target) {
      const conflicting = await client.query(`
        SELECT 1 FROM jira_field_mappings WHERE source_instance = $1 AND project = $2 AND target = $3 AND source_field <> $4
      `, [issue.source_instance, issue.scope, target, sourceField]);
      const implicit = [...defaultMappings].find(([key, value]) => key !== sourceField && value === target);
      const override = implicit && await client.query(
        "SELECT 1 FROM jira_field_mappings WHERE source_instance = $1 AND project = $2 AND source_field = $3",
        [issue.source_instance, issue.scope, implicit[0]],
      );
      if (conflicting.rowCount || (implicit && !override?.rowCount)) {
        await client.query("ROLLBACK");
        return false;
      }
    }
    await client.query(`
      INSERT INTO jira_field_mappings (source_instance, project, source_field, target) VALUES ($1, $2, $3, $4)
      ON CONFLICT (source_instance, project, source_field) DO UPDATE SET target = EXCLUDED.target
    `, [issue.source_instance, issue.scope, sourceField, target]);
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

const fieldObservation = `
  SELECT key,
    COALESCE(jira->'editFields'->key->>'label', jira->'createFields'->key->>'label', jira->'names'->>key, key) AS label,
    COALESCE(jira->'editFields'->key->'schema', jira->'createFields'->key->'schema', jira->'schemas'->key) AS schema,
    CASE WHEN key = 'key' THEN to_jsonb(record_key) ELSE jira->'values'->key END AS value,
    jira->'createFields'->key->>'required' AS required_create,
    jira->'editFields'->key->>'required' AS required_edit
`;

export async function jiraFieldProjects() {
  const { rows } = await db.query(`
    SELECT source_instance AS instance, scope AS project, count(*)::integer AS issue_count
    FROM imported_records WHERE source = 'jira'
    GROUP BY source_instance, scope ORDER BY scope, source_instance
  `);
  return rows;
}

export async function jiraProjectFields(instance: string, project: string) {
  const [{ rows: fields }, { rows: mappings }, { rows: custom }] = await Promise.all([
    db.query(`
      WITH records AS (
        SELECT record_key, metadata->'jira' AS jira FROM imported_records
        WHERE source = 'jira' AND source_instance = $1 AND scope = $2
      ), observations AS (
        SELECT observation.* FROM records
        CROSS JOIN LATERAL (
          SELECT jsonb_object_keys(COALESCE(NULLIF(jira->'values', 'null'::jsonb), '{}'::jsonb)) AS key
          UNION SELECT jsonb_object_keys(COALESCE(NULLIF(jira->'createFields', 'null'::jsonb), '{}'::jsonb))
          UNION SELECT jsonb_object_keys(COALESCE(NULLIF(jira->'editFields', 'null'::jsonb), '{}'::jsonb))
          UNION SELECT unnest($3::text[])
        ) AS keys
        CROSS JOIN LATERAL (${fieldObservation}) observation
      )
      SELECT key, COALESCE(max(label) FILTER (WHERE label <> key), key) AS label,
        count(*)::integer AS issue_count,
        count(*) FILTER (WHERE value IS NOT NULL AND value <> 'null'::jsonb)::integer AS populated,
        count(*) FILTER (WHERE required_create = 'true')::integer AS required_create,
        count(*) FILTER (WHERE required_edit = 'true')::integer AS required_edit
      FROM observations GROUP BY key ORDER BY lower(COALESCE(max(label) FILTER (WHERE label <> key), key)), key
    `, [instance, project, [...defaultMappings.keys()]]),
    db.query("SELECT source_field, target FROM jira_field_mappings WHERE source_instance = $1 AND project = $2", [instance, project]),
    db.query("SELECT key, label, schema FROM issue_custom_fields ORDER BY label, key"),
  ]);
  const overrides = new Map(mappings.map(({ source_field, target }) => [source_field, target]));
  const catalog = new Map(fields.map(field => [field.key, field]));
  for (const key of overrides.keys()) {
    if (!catalog.has(key)) catalog.set(key, { key, label: key, issue_count: 0, populated: 0, required_create: 0, required_edit: 0 });
  }
  return {
    targets: [...builtInFields, ...custom],
    fields: [...catalog.values()].map(field => ({
      ...field, mappedTo: (overrides.get(field.key) ?? defaultMappings.get(field.key)) || null,
      configured: overrides.has(field.key),
    })),
  };
}

export async function jiraFieldLocations(instance: string, project: string, field: string, offset: number) {
  const parameters = [instance, project, field, defaultMappings.has(field)];
  const locations = `
    SELECT 'jira:' || source_instance || ':' || upstream_id AS id, record_key, title,
      COALESCE(metadata->>'type', 'Unknown') AS issue_type,
      CASE WHEN $3 = 'key' THEN to_jsonb(record_key) ELSE metadata->'jira'->'values'->$3 END AS value,
      metadata->'jira'->'createFields'->$3->>'required' AS required_create,
      metadata->'jira'->'editFields'->$3->>'required' AS required_edit
    FROM imported_records
    WHERE source = 'jira' AND source_instance = $1 AND scope = $2
      AND ($4::boolean OR metadata->'jira'->'values' ? $3
        OR metadata->'jira'->'createFields' ? $3 OR metadata->'jira'->'editFields' ? $3)
  `;
  const [{ rows }, { rows: types }] = await Promise.all([
    db.query(`SELECT id, record_key, title, issue_type, required_create, required_edit,
      (value IS NOT NULL AND value <> 'null'::jsonb) AS populated
      FROM (${locations}) observed ORDER BY record_key, id LIMIT 51 OFFSET $5`, [...parameters, offset]),
    db.query(`SELECT issue_type, count(*)::integer AS issue_count,
      count(*) FILTER (WHERE value IS NOT NULL AND value <> 'null'::jsonb)::integer AS populated
      FROM (${locations}) observed GROUP BY issue_type ORDER BY issue_type`, parameters),
  ]);
  return { types, rows: rows.slice(0, 50), nextOffset: rows.length > 50 ? offset + 50 : null };
}

export async function updateProjectFieldMapping(instance: string, project: string, sourceField: string, target: string, newLabel: string) {
  const { rows: [issue] } = await db.query(`
    SELECT source_instance, scope, metadata, record_key AS key FROM imported_records
    WHERE source = 'jira' AND source_instance = $1 AND scope = $2
      AND ($4::boolean OR metadata->'jira'->'values' ? $3
        OR metadata->'jira'->'createFields' ? $3 OR metadata->'jira'->'editFields' ? $3)
    ORDER BY imported_at DESC LIMIT 1
  `, [instance, project, sourceField, defaultMappings.has(sourceField)]);
  if (issue) return updateIssueMapping(issue, sourceField, target, newLabel);
  if (!target && !newLabel) {
    const result = await db.query(`
      DELETE FROM jira_field_mappings WHERE source_instance = $1 AND project = $2 AND source_field = $3
    `, [instance, project, sourceField]);
    return Boolean(result.rowCount);
  }
  return false;
}
