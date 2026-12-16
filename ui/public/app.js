const title = document.querySelector("#title");
const notice = document.querySelector("#notice");
const content = document.querySelector("#content");
const tabs = { overview: "Overview", spaces: "Spaces", pages: "Pages", issues: "Issues", projects: "Projects", "space-admin": "Space administration", page: "Page", issue: "Issue", admin: "Admin" };
let drawId = 0;
let disposeEditor = () => {};

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error ?? "Request failed.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function section(heading, rows, empty) {
  const card = element("section", "", "card");
  card.append(element("h2", heading));
  if (!rows.length) card.append(element("p", empty));
  for (const [label, detail, body] of rows) {
    const row = element(body ? "details" : "div", "", "row");
    row.append(element(body ? "summary" : "strong", label), element("div", detail, "meta"));
    if (body) row.append(element("p", body));
    card.append(row);
  }
  return card;
}

let toolingToken = "";
let workspaceAccess = null;

function admin() {
  if (toolingToken && workspaceAccess?.role === "admin") return tools();
  if (toolingToken) {
    const card = section("Space access", [], workspaceAccess.scope + " · " + workspaceAccess.role);
    const signOut = element("button", "Sign out");
    signOut.addEventListener("click", clearAccess);
    card.append(signOut);
    return card;
  }

  const card = section("Admin sign-in", [], "Enter the administrator token or a token issued for your space.");
  const form = document.createElement("form");
  const label = element("label", "Tooling token");
  label.htmlFor = "tooling-token";
  const input = document.createElement("input");
  input.id = "tooling-token";
  input.type = "password";
  input.autocomplete = "off";
  input.required = true;
  const signIn = element("button", "Sign in");
  signIn.type = "submit";
  const status = element("p");
  status.setAttribute("role", "status");
  form.append(label, input, document.createTextNode(" "), signIn, status);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    signIn.disabled = true;
    status.textContent = "Signing in…";
    const candidate = input.value.trim();
    try {
      const access = await api("/api/access", { headers: { Authorization: "Bearer " + candidate } });
      if (!card.isConnected) return;
      toolingToken = candidate;
      workspaceAccess = access;
      if (access.role !== "admin") {
        location.hash = "#pages/" + encodeURIComponent(access.scope);
        return;
      }
      const panel = tools();
      card.replaceWith(panel);
      panel.querySelector("button").focus();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      signIn.disabled = false;
    }
  });
  card.append(form);
  return card;
}

function clearAccess() {
  toolingToken = "";
  workspaceAccess = null;
  if (["#admin-tools", "#admin-fields"].includes(location.hash)) location.hash = "admin";
  void render();
  content.querySelector("input")?.focus();
}

function fieldAdministration() {
  const panel = element("section", "", "card field-admin");
  const project = element("select");
  project.setAttribute("aria-label", "Jira project for field mappings");
  const search = element("input");
  search.type = "search";
  search.placeholder = "Filter fields by name, ID, or destination";
  search.setAttribute("aria-label", "Filter mapping fields");
  const required = element("input");
  required.type = "checkbox";
  const requiredLabel = element("label");
  requiredLabel.append(required, " Required fields only");
  const status = element("p", "Loading imported Jira projects…", "meta");
  status.setAttribute("role", "status");
  const list = element("div", "", "field-admin-list");
  const detail = element("div", "", "field-admin-detail");
  const filters = element("div", "", "field-admin-filters");
  filters.append(project, search, requiredLabel);
  const layout = element("div", "", "field-admin-layout");
  layout.append(list, detail);
  panel.append(element("h2", "Fields"), filters, status, layout);
  let selection;
  let data;
  let selectedKey = "";
  let requestId = 0;

  function endpoint(path = "", extra = {}) {
    return "/api/admin/fields" + path + "?" + new URLSearchParams({
      instance: selection.instance, project: selection.project, ...extra,
    });
  }

  function drawList() {
    if (!data) return;
    list.replaceChildren();
    const query = search.value.trim().toLowerCase();
    for (const field of data.fields) {
      const destination = data.targets.find(target => target.key === field.mappedTo)?.label ?? "Unmapped";
      if (required.checked && !field.required_create && !field.required_edit) continue;
      if (!`${field.label} ${field.key} ${destination}`.toLowerCase().includes(query)) continue;
      const row = element("button", "", "field-choice");
      row.type = "button";
      row.setAttribute("aria-pressed", String(selectedKey === field.key));
      row.append(element("strong", field.label), element("span", field.key + " → " + destination, "meta"));
      row.addEventListener("click", () => {
        selectedKey = field.key;
        drawList();
        showField(field);
      });
      list.append(row);
    }
    if (!list.children.length) list.append(element("p", "No matching fields.", "meta"));
  }

  function showField(field) {
    const summary = element("p", `${field.issue_count} issues report this field · ${field.populated} with values · ${field.required_create} required on create · ${field.required_edit} required on edit`, "meta");
    const form = element("form", "", "space-grant-form");
    const target = element("select");
    target.setAttribute("aria-label", "Mapping destination");
    for (const item of [{ key: "", label: "Unmapped" }, ...data.targets, { key: "__new", label: "Create a new field" }]) {
      const option = element("option", item.label);
      option.value = item.key;
      option.selected = item.key === (field.mappedTo ?? "");
      target.append(option);
    }
    const newLabel = element("input");
    newLabel.placeholder = "New field name";
    newLabel.maxLength = 100;
    newLabel.hidden = true;
    newLabel.setAttribute("aria-label", "New workspace field name");
    target.addEventListener("change", () => {
      newLabel.hidden = target.value !== "__new";
      newLabel.required = !newLabel.hidden;
    });
    const save = element("button", "Save mapping");
    save.type = "submit";
    form.append(target, newLabel, save);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      save.disabled = true;
      const currentRequest = requestId;
      try {
        const updated = await adminRequest(endpoint(), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceField: field.key,
            target: target.value === "__new" ? "" : target.value,
            newLabel: target.value === "__new" ? newLabel.value : "",
          }),
        });
        if (currentRequest !== requestId) return;
        data = updated;
        drawList();
        const selected = data.fields.find(item => item.key === selectedKey);
        if (selected) showField(selected);
        else detail.replaceChildren();
        status.textContent = "Project mapping saved.";
      } catch (error) {
        if (currentRequest === requestId) status.textContent = error.message;
      } finally { save.disabled = false; }
    });
    const locations = element("section", "", "field-locations");
    const typeSummary = element("div", "", "meta");
    const issues = element("ul");
    const more = element("button", "Load more issues", "quiet-button");
    more.hidden = true;
    locations.append(element("h4", "Use locations"), typeSummary, issues, more);
    detail.replaceChildren(element("h3", field.label), summary,
      element("p", field.configured ? "Project mapping" : "Default mapping", "meta"), form, locations);
    let offset = 0;
    async function loadLocations() {
      more.disabled = true;
      try {
        const result = await adminRequest(endpoint("/locations", { field: field.key, offset: String(offset) }));
        if (!locations.isConnected || requestId !== locationRequest) return;
        typeSummary.textContent = result.types.length
          ? result.types.map(type => `${type.issue_type} (${type.issue_count})`).join(" · ")
          : "No imported issues currently report this field.";
        for (const issue of result.rows) {
          const row = element("li");
          const link = element("a", issue.record_key + " · " + issue.title);
          link.href = "#issue/" + encodeURIComponent(issue.id);
          const facts = [issue.issue_type, issue.populated ? "Has value" : "No value"];
          if (issue.required_create === "true") facts.push("Required on create");
          if (issue.required_edit === "true") facts.push("Required on edit");
          row.append(link, element("div", facts.join(" · "), "meta"));
          issues.append(row);
        }
        more.hidden = result.nextOffset === null;
        if (result.nextOffset !== null) offset = result.nextOffset;
      } catch (error) {
        typeSummary.textContent = error.message;
      } finally { more.disabled = false; }
    }
    const locationRequest = requestId;
    more.addEventListener("click", () => void loadLocations());
    void loadLocations();
  }

  async function loadProject() {
    const currentRequest = ++requestId;
    selection = project.selectedOptions[0]?.catalog;
    data = null;
    selectedKey = "";
    list.replaceChildren();
    detail.replaceChildren(element("p", "Select a source field to configure it and see where it is used.", "meta"));
    if (!selection) return;
    status.textContent = "Loading fields…";
    try {
      const catalog = await adminRequest(endpoint());
      if (currentRequest !== requestId || !panel.isConnected) return;
      data = catalog;
      status.textContent = `${selection.issue_count} imported issues · ${data.fields.length} fields`;
      drawList();
    } catch (error) {
      if (currentRequest === requestId) status.textContent = error.message;
    }
  }

  async function loadProjects() {
    try {
      const projects = await adminRequest("/api/admin/fields");
      if (!panel.isConnected) return;
      for (const entry of projects) {
        const duplicate = projects.some(other => other !== entry && other.project === entry.project);
        const option = element("option", duplicate ? entry.project + " · " + entry.instance.slice(0, 8) : entry.project);
        option.catalog = entry;
        project.append(option);
      }
      if (projects.length) await loadProject();
      else status.textContent = "Import a Jira project through Tools to populate the field catalog.";
    } catch (error) { status.textContent = error.message; }
  }

  project.addEventListener("change", () => void loadProject());
  search.addEventListener("input", drawList);
  required.addEventListener("change", drawList);
  void loadProjects();
  return panel;
}


function tools() {
  const container = element("div");
  const navigation = element("nav");
  navigation.setAttribute("aria-label", "Admin sections");
  const activeTab = element("a", "Tools");
  activeTab.href = "#admin-tools";
  const signOut = element("button", "Sign out");
  signOut.type = "button";
  signOut.addEventListener("click", clearAccess);
  const fieldsTab = element("a", "Fields");
  fieldsTab.href = "#admin-fields";
  navigation.append(activeTab, fieldsTab, signOut);
  container.append(navigation);
  if (location.hash === "#admin-fields") {
    fieldsTab.setAttribute("aria-current", "page");
    container.append(fieldAdministration());
    return container;
  }
  if (location.hash !== "#admin-tools") return container;
  activeTab.setAttribute("aria-current", "page");
  const card = section("Tools", [], "Check connector configuration or seed synthetic workspace data.");
  const status = element("p");
  status.setAttribute("role", "status");
  const check = element("button", "Check connectors");
  const seed = element("button", "Seed demo workspace");
  async function runTool(seeding) {
    check.disabled = seed.disabled = true;
    status.textContent = seeding ? "Seeding…" : "Checking…";
    try {
      const result = await api(seeding ? "/api/admin/tooling/seed" : "/api/admin/tooling", {
        method: seeding ? "POST" : "GET",
        headers: { Authorization: "Bearer " + toolingToken },
      });
      status.textContent = seeding
        ? `Added ${result.spaces} spaces, ${result.pages} pages, and ${result.issues} issues.`
        : `Confluence: ${result.confluenceConfigured ? "configured" : "not configured"}. Jira: ${result.jiraConfigured ? "configured" : "not configured"}.`;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      check.disabled = seed.disabled = false;
    }
  }
  check.addEventListener("click", () => void runTool(false));
  seed.addEventListener("click", () => void runTool(true));
  card.append(check, document.createTextNode(" "), seed, status);
  container.append(card, sourceImports());
  return container;
}

function sourceImports() {
  const card = section("Source imports", [], "Preview or import Confluence pages and Jira issues.");
  const form = document.createElement("form");
  const source = document.createElement("select");
  source.setAttribute("aria-label", "Source");
  for (const [value, label] of [["confluence", "Confluence"], ["jira", "Jira"]]) {
    const option = element("option", label);
    option.value = value;
    source.append(option);
  }
  const spaces = element("fieldset");
  const spaceFilter = element("input");
  spaceFilter.placeholder = "Filter spaces";
  spaceFilter.setAttribute("aria-label", "Filter Confluence spaces");
  const spaceList = element("div");
  spaceList.style.maxHeight = "14rem";
  spaceList.style.overflowY = "auto";
  spaces.append(element("legend", "Confluence spaces"), spaceFilter, spaceList);
  spaceFilter.addEventListener("input", () => {
    const query = spaceFilter.value.trim().toLowerCase();
    for (const row of spaceList.children) row.hidden = !row.textContent.toLowerCase().includes(query);
  });
  const projects = element("select");
  projects.setAttribute("aria-label", "Jira project");
  const catalogStatus = element("p");
  catalogStatus.setAttribute("role", "status");
  const limit = document.createElement("input");
  limit.type = "number";
  limit.min = "1";
  limit.max = "500";
  limit.value = "50";
  limit.required = true;
  limit.setAttribute("aria-label", "Maximum records per scope");
  const offset = document.createElement("input");
  offset.type = "number";
  offset.min = "0";
  offset.max = "1000000";
  offset.value = "0";
  offset.required = true;
  offset.setAttribute("aria-label", "Starting offset");
  const preview = element("button", "Preview source");
  const save = element("button", "Import to workspace");
  preview.type = save.type = "submit";
  const status = element("p");
  status.setAttribute("role", "status");
  const results = element("div");
  const inventory = element("div");
  const refresh = element("button", "Refresh imported records");
  const normalize = element("button", "Normalize imported pages");
  normalize.type = "button";
  normalize.addEventListener("click", async () => {
    normalize.disabled = true;
    try {
      let total = 0;
      let batch;
      status.textContent = "Normalizing…";
      do {
        batch = await adminRequest("/api/admin/tooling/normalize", { method: "POST" });
        total += batch.normalized;
      } while (batch.more && card.isConnected);
      status.textContent = "Normalized " + total + " pages.";
      await loadInventory();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      normalize.disabled = false;
    }
  });
  refresh.type = "button";
  const authorization = { Authorization: "Bearer " + toolingToken };
  const importEndpoint = "/api/admin/tooling/import";
  const messages = { confluence: "Loading Confluence spaces…", jira: "Loading Jira projects…" };
  let busy = false;

  function selectedScopes() {
    return source.value === "confluence"
      ? Array.from(spaceList.querySelectorAll("input:checked"), input => input.value)
      : projects.value ? [projects.value] : [];
  }

  function updateControls() {
    const isConfluence = source.value === "confluence";
    spaces.hidden = !isConfluence;
    projects.hidden = isConfluence;
    catalogStatus.textContent = messages[source.value];
    preview.disabled = save.disabled = busy || !selectedScopes().length;
  }

  async function loadCatalog(kind) {
    try {
      const entries = await api("/api/admin/tooling/catalog?source=" + kind, { headers: authorization });
      if (kind === "confluence") {
        for (const { id, key, name } of entries) {
          const checkbox = element("input");
          checkbox.type = "checkbox";
          checkbox.value = key;
          const row = element("div");
          const label = element("label");
          label.append(checkbox, ` ${name} (${key}${id ? ", ID " + id : ""})`);
          row.append(label);
          spaceList.append(row);
        }
        spaceFilter.dispatchEvent(new Event("input"));
      } else {
        for (const { key, name } of entries) {
          const option = element("option", `${name} (${key})`);
          option.value = key;
          projects.append(option);
        }
      }
      messages[kind] = entries.length ? "" : "No accessible entries found.";
    } catch (error) {
      messages[kind] = error.message;
    }
    updateControls();
  }

  async function loadInventory() {
    try {
      const records = await api("/api/admin/tooling/imported", { headers: authorization });
      inventory.replaceChildren(section("Recent imports", records.map(record => [
        record.title,
        [record.source, record.scope, record.record_key, record.status, record.parent_id && "Parent " + record.parent_id].filter(Boolean).join(" · "),
        record.preview,
      ]), "No imported records yet."));
    } catch (error) {
      inventory.textContent = error.message;
    }
  }

  const importRecoveryKey = "workspace-active-import";
  function remember(job) {
    try {
      if (job) sessionStorage.setItem(importRecoveryKey, JSON.stringify(job));
      else sessionStorage.removeItem(importRecoveryKey);
    } catch {
      // The database still retains the job if browser storage is unavailable.
    }
  }

  function showImportResult(scope, kind, result) {
    const { found, saved, nextOffset, sample, commentsSaved, issueMetadataAvailable } = result;
    const details = [
      "Found " + found + ". Saved " + saved + " records and " + commentsSaved + " comments.",
      kind === "jira" && saved ? "Field metadata available for " + issueMetadataAvailable + " issues." : "",
      nextOffset === null ? "End of results." : "Next offset: " + nextOffset + ".",
    ].filter(Boolean);
    const batch = section(scope, sample.map(record => [record.title, record.key]), "No records found.");
    batch.prepend(element("p", details.join(" ")));
    results.append(batch);
  }

  async function poll(scope, jobId) {
    while (toolingToken && card.isConnected) {
      let run;
      try {
        run = await api(importEndpoint + "?" + new URLSearchParams({ id: jobId }), { headers: authorization });
      } catch (error) {
        if (error.status && ![429, 502, 503, 504].includes(error.status)) throw error;
        status.textContent = "Waiting to reconnect to the import worker…";
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }
      if (!run || run.status === "failed" || run.status === "complete") remember(null);
      if (!run) throw new Error("Import status is unavailable.");
      if (run.status === "failed") throw new Error(scope + ": " + run.error);
      if (run.status === "complete") return run.result;
      status.textContent = run.status === "queued" ? "Queued " + scope + "…" : "Reading " + scope + "…";
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return null;
  }

  async function resumeImport() {
    let job;
    try { job = JSON.parse(sessionStorage.getItem(importRecoveryKey)); } catch {}
    if (!job?.id) return;
    busy = true;
    updateControls();
    try {
      const result = await poll(job.scope, job.id);
      if (!result) return;
      showImportResult(job.scope, job.kind, result);
      status.textContent = "Import request finished.";
      if (result.saved) await loadInventory();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      updateControls();
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const selected = selectedScopes();
    if (!selected.length || busy) return;
    const params = new URLSearchParams({
      source: source.value, limit: limit.value, offset: offset.value,
      mode: event.submitter === save ? "import" : "preview",
    });
    busy = true;
    updateControls();
    results.replaceChildren();
    let savedCount = 0;
    try {
      for (const scope of selected) {
        status.textContent = "Reading " + scope + "…";
        params.set("scope", scope);
        const job = await api(importEndpoint + "?" + params, { method: "POST", headers: authorization });
        remember({ id: job.id, scope, kind: source.value });
        const result = await poll(scope, job.id);
        if (!result) return;
        savedCount += result.saved;
        showImportResult(scope, source.value, result);
      }
      status.textContent = "Finished " + selected.length + (selected.length === 1 ? " selection." : " selections.");
    } catch (error) {
      status.textContent = error.message;
    } finally {
      if (savedCount && card.isConnected) await loadInventory();
      busy = false;
      updateControls();
    }
  });
  source.addEventListener("change", updateControls);
  spaceList.addEventListener("change", updateControls);
  projects.addEventListener("change", updateControls);
  refresh.addEventListener("click", () => void loadInventory());
  const emptyProject = element("option", "Select a Jira project");
  emptyProject.value = "";
  projects.append(emptyProject);
  form.append(source, catalogStatus, spaces, projects, " Limit ", limit, " Offset ", offset, " ", preview, " ", save);
  card.append(form, status, results, refresh, " ", normalize, inventory);
  updateControls();
  void loadCatalog("confluence");
  void loadCatalog("jira");
  void resumeImport();
  void loadInventory();
  return card;
}

function adminRequest(path, options = {}) {
  return api(path, { ...options, headers: { ...options.headers, Authorization: "Bearer " + toolingToken } });
}

async function browseImported(view, scope, show) {
  const panel = element("section", "", "card");
  const list = element("div");
  panel.append(list);
  let offset = 0;
  const more = element("button", "Load more");
  more.hidden = true;
  panel.append(more);
  show(panel);
  async function load() {
    more.disabled = true;
    try {
      const params = new URLSearchParams({ view, scope, offset: String(offset) });
      const { rows, nextOffset } = await adminRequest("/api/admin/content?" + params);
      if (!panel.isConnected) return;
      if (!rows.length && !offset) list.append(element("p", "No records in this view."));
      for (const record of rows) {
        const row = element("div", "", "row");
        if (view === "pages" || view === "spaces" || view === "projects") {
          const link = element("a", record.title);
          link.href = view === "pages"
            ? "#page/" + encodeURIComponent(record.id)
            : (view === "projects" ? "#issues/" : "#pages/") + encodeURIComponent(record.scope);
          row.append(link, element("div", view === "pages" ? record.scope : record.source, "meta"));
          if (view === "spaces" && workspaceAccess?.role === "admin") row.append(spaceSettingsLink(record.scope));
        } else {
          const link = element("a", record.title);
          link.href = "#issue/" + encodeURIComponent(record.id);
          row.append(link);
          row.append(element("div", `${record.key} · ${record.scope} · ${record.status}`, "meta"));

        }
        list.append(row);
      }
      more.hidden = nextOffset === null;
      if (nextOffset !== null) offset = nextOffset;
    } catch (error) {
      if (panel.isConnected) list.append(element("p", error.message));
    } finally {
      more.disabled = false;
    }
  }
  more.addEventListener("click", () => void load());
  await load();
}

async function showSpaceAdmin(scope, show) {
  const panel = element("section", "", "card space-admin");
  const heading = element("h2", scope + " settings");
  const status = element("p", "Loading space settings…");
  status.setAttribute("role", "status");
  const content = element("div");
  panel.append(heading, status, content);
  show(panel);
  function request(action, params = {}, method = "GET") {
    return adminRequest("/api/admin/space/" + action + "?" + new URLSearchParams({ scope, ...params }), { method });
  }

  async function load(revealedToken) {
    try {
      const [settings, trash] = await Promise.all([request("settings"), request("trash")]);
      if (!panel.isConnected) return;
      status.textContent = "";
      const access = element("section");
      access.append(element("h3", "Permissions"));
      if (settings.local) {
        const visibility = element("label");
        const checkbox = element("input");
        checkbox.type = "checkbox";
        checkbox.checked = settings.public_demo;
        checkbox.addEventListener("change", async () => {
          checkbox.disabled = true;
          try {
            await request("settings", { public: String(checkbox.checked) }, "POST");
            status.textContent = "Visibility saved.";
          } catch (error) {
            checkbox.checked = !checkbox.checked;
            status.textContent = error.message;
          } finally {
            checkbox.disabled = false;
          }
        });
        visibility.append(checkbox, " Include local demo content in public views");
        access.append(visibility);
      }
      const form = element("form", "", "space-grant-form");
      const label = element("input");
      label.required = true;
      label.maxLength = 100;
      label.placeholder = "Recipient or purpose";
      label.setAttribute("aria-label", "Grant label");
      const role = element("select");
      role.setAttribute("aria-label", "Space role");
      for (const name of ["Reader", "Editor"]) {
        const option = element("option", name);
        option.value = name.toLowerCase();
        role.append(option);
      }
      const create = element("button", "Create access token");
      create.type = "submit";
      form.append(label, role, create);
      form.addEventListener("submit", async event => {
        event.preventDefault();
        create.disabled = true;
        try {
          const grant = await request("grants", { label: label.value, role: role.value }, "POST");
          await load(grant.token);
        } catch (error) {
          status.textContent = error.message;
        } finally {
          create.disabled = false;
        }
      });
      access.append(form);
      if (revealedToken) {
        const reveal = element("label", "Copy this token now");
        const token = element("input");
        token.readOnly = true;
        token.value = revealedToken;
        token.addEventListener("focus", () => token.select());
        reveal.append(token);
        access.append(reveal);
      }
      if (!settings.grants.length) access.append(element("p", "No active space tokens."));
      for (const grant of settings.grants) {
        const row = element("div", "", "row space-action-row");
        const revoke = element("button", "Revoke", "quiet-button");
        revoke.addEventListener("click", async () => {
          if (!window.confirm("Revoke access for " + grant.label + "?")) return;
          revoke.disabled = true;
          try {
            await request("grants", { id: grant.id }, "DELETE");
            await load();
          } catch (error) {
            status.textContent = error.message;
            revoke.disabled = false;
          }
        });
        row.append(element("span", grant.label + " · " + grant.role), revoke);
        access.append(row);
      }
      const recycleBin = element("section");
      recycleBin.append(element("h3", "Trash"));
      if (!trash.length) recycleBin.append(element("p", "No deleted pages."));
      for (const page of trash) {
        const row = element("div", "", "row space-action-row");
        const restore = element("button", "Restore", "quiet-button");
        restore.addEventListener("click", async () => {
          restore.disabled = true;
          try {
            await request("trash", { id: page.id, action: "restore" }, "POST");
            await load();
          } catch (error) {
            status.textContent = error.message;
            restore.disabled = false;
          }
        });
        row.append(element("span", page.title + " · " + new Date(page.deleted_at).toLocaleString()), restore);
        recycleBin.append(row);
      }
      content.replaceChildren(access, recycleBin);
    } catch (error) {
      status.textContent = error.message;
    }
  }
  await load();
}

function spaceSettingsLink(scope) {
  const link = element("a", "Space settings", "space-settings-link");
  link.href = "#space-admin/" + encodeURIComponent(scope);
  return link;
}


function discussion(kind, id, canPost) {
  const panel = element("section", "", "discussion");
  const feedback = element("p", "", "meta");
  feedback.setAttribute("role", "status");
  const threads = element("div");
  const more = element("button", "Load more comments", "quiet-button");
  more.hidden = true;
  const comments = new Map();
  let nextOffset = 0;
  function composer(parent = null) {
    const form = element("form", "", "comment-form");
    const box = element("textarea");
    box.required = true;
    box.maxLength = 10000;
    box.rows = parent ? 3 : 4;
    box.setAttribute("aria-label", parent ? "Reply text" : "Comment text");
    const submit = element("button", parent ? "Post reply" : "Post comment");
    submit.type = "submit";
    const message = element("p", "", "meta");
    message.setAttribute("role", "status");
    form.append(box, submit, message);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await adminRequest("/api/admin/discussion?" + new URLSearchParams({ kind, id }), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: box.value, parent }),
        });
        box.value = "";
        const count = comments.size;
        comments.clear();
        nextOffset = 0;
        do { await load(); } while (nextOffset !== null && comments.size <= count && panel.isConnected);
        feedback.textContent = parent ? "Reply posted." : "Comment posted.";
      } catch (error) {
        message.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
    return form;
  }

  function redraw() {
    threads.replaceChildren();
    if (!comments.size) threads.append(element("p", "No comments yet.", "meta"));
    const branches = new Map();
    for (const comment of comments.values()) {
      const article = element("article", "", "thread-comment");
      const byline = [comment.author, comment.created_at && new Date(comment.created_at).toLocaleString(),
        comment.source === "local" ? null : comment.source].filter(Boolean).join(" · ");
      const body = element("div", comment.body ?? "", "comment-body");
      if (comment.html) body.innerHTML = comment.html;
      const children = element("div", "", "thread-children");
      article.append(element("div", byline, "meta"), body);
      if (canPost) {
        const reply = element("button", "Reply", "quiet-button");
        reply.type = "button";
        reply.setAttribute("aria-expanded", "false");
        let editor;
        reply.addEventListener("click", () => {
          if (!editor) {
            editor = composer(comment.id);
            children.before(editor);
            reply.setAttribute("aria-expanded", "true");
            editor.querySelector("textarea").focus();
          } else {
            editor.remove();
            editor = null;
            reply.setAttribute("aria-expanded", "false");
          }
        });
        article.append(reply);
      }
      article.append(children);
      branches.set(comment.id, { article, children });
    }
    for (const comment of comments.values()) {
      const node = branches.get(comment.id);
      const parent = branches.get(comment.parent_id);
      if (parent && !node.article.contains(parent.children)) parent.children.append(node.article);
      else threads.append(node.article);
    }
  }

  async function load() {
    more.disabled = true;
    try {
      const params = new URLSearchParams({ kind, id, offset: String(nextOffset ?? 0) });
      const page = await adminRequest("/api/admin/discussion?" + params);
      for (const comment of page.rows) comments.set(comment.id, comment);
      nextOffset = page.nextOffset;
      more.hidden = nextOffset === null;
      redraw();
    } catch (error) {
      feedback.textContent = error.message;
      nextOffset = null;
    } finally {
      more.disabled = false;
    }
  }

  more.addEventListener("click", () => void load());
  panel.append(element("h3", "Discussion"), feedback, threads, more);
  if (canPost) panel.append(composer());
  void load();
  return panel;
}

function valueText(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(valueText).filter(Boolean).join(", ");
  if (typeof value === "object") return value.displayName ?? value.name ?? value.value ?? value.key ?? JSON.stringify(value);
  return String(value);
}

function jiraFieldPanel(issue, onChange) {
  const panel = element("details", "", "jira-fields");
  panel.append(element("summary", "Jira fields and mappings"));
  const body = element("div");
  panel.append(body);
  let data = issue.fields;
  let filter = "required";
  function draw() {
    const description = element("p", `Mappings apply to Jira project ${issue.scope}. Create metadata: ${data.createMetadata ? "available" : "unavailable"}. Edit metadata: ${data.editMetadata}.`, "meta");
    const search = element("input");
    search.placeholder = "Filter by name or Jira field ID";
    search.setAttribute("aria-label", "Filter Jira fields");
    const mode = element("select");
    mode.setAttribute("aria-label", "Jira field filter");
    for (const [value, label] of [["required", "Required fields"], ["populated", "Fields with values"], ["all", "All fields"]]) {
      const option = element("option", label);
      option.value = value;
      option.selected = value === filter;
      mode.append(option);
    }
    if (filter === "required" && !data.createMetadata && data.editMetadata !== "available") {
      filter = mode.value = "populated";
    }
    const rows = element("div");
    const feedback = element("p", "", "meta");
    feedback.setAttribute("role", "status");
    function showFields() {
      rows.replaceChildren();
      const query = search.value.trim().toLowerCase();
      const selected = data.fields.filter(field => (
        (filter === "all" || (filter === "required" && (field.requiredOnCreate || field.requiredOnEdit)) ||
          (filter === "populated" && field.value !== null)) &&
        (field.key + " " + field.label).toLowerCase().includes(query)
      ));
      for (const field of selected) {
        const row = element("form", "", "jira-field");
        const title = element("strong", field.label);
        const required = value => value === null ? "unknown" : value ? "required" : "optional";
        const info = element("div", `${field.key} · Create: ${required(field.requiredOnCreate)} · Edit: ${required(field.requiredOnEdit)}`, "meta");
        const value = element("p", valueText(field.value) || "No source value");
        const targets = element("select");
        targets.setAttribute("aria-label", "Destination for " + field.label);
        for (const item of [{ key: "", label: "Unmapped" }, ...data.targets, { key: "__new", label: "Create a new field" }]) {
          const option = element("option", item.label);
          option.value = item.key;
          option.selected = item.key === (field.mappedTo ?? "");
          targets.append(option);
        }
        const newName = element("input");
        newName.placeholder = "New field name";
        newName.maxLength = 100;
        newName.hidden = true;
        newName.setAttribute("aria-label", "New field name for " + field.label);
        targets.addEventListener("change", () => {
          newName.hidden = targets.value !== "__new";
          newName.required = targets.value === "__new";
        });
        const save = element("button", "Save mapping", "quiet-button");
        save.type = "submit";
        row.append(title, info, value, targets, " ", newName, " ", save);
        row.addEventListener("submit", async event => {
          event.preventDefault();
          save.disabled = true;
          try {
            data = await adminRequest("/api/admin/issue/mapping?" + new URLSearchParams({ id: issue.id }), {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                sourceField: field.key,
                target: targets.value === "__new" ? "" : targets.value,
                newLabel: targets.value === "__new" ? newName.value : "",
              }),
            });
            showFields();
            onChange(data);
            feedback.textContent = "Mapping saved.";
          } catch (error) {
            feedback.textContent = error.message;
          } finally { save.disabled = false; }
        });
        rows.append(row);
      }
      if (!selected.length) rows.append(element("p", "No fields match this filter.", "meta"));
    }
    mode.addEventListener("change", () => { filter = mode.value; showFields(); });
    search.addEventListener("input", showFields);
    body.replaceChildren(description, mode, " ", search, feedback, rows);
    showFields();
  }
  draw();
  return panel;
}

async function showIssue(id, show) {
  const panel = element("article", "", "page-sheet");
  const status = element("p", "Loading issue…", "meta");
  status.setAttribute("role", "status");
  panel.append(status);
  show(panel);
  try {
    const issue = await adminRequest("/api/admin/issue?" + new URLSearchParams({ id }));
    if (!panel.isConnected) return;
    const back = element("a", "Back to issues");
    back.href = "#issues/" + encodeURIComponent(issue.scope);
    const title = element("h2");
    const meta = element("p", "", "meta");
    const body = element("div", "", "comment-body");
    const mapped = element("dl", "", "mapped-fields");
    function displayFields(data) {
      const values = new Map(data?.fields.filter(field => field.mappedTo && field.value !== null)
        .map(field => [field.mappedTo, valueText(field.value)]) ?? []);
      title.textContent = values.get("title") || issue.title;
      meta.textContent = [values.get("key") || issue.key, issue.scope, values.get("status") || issue.status, values.get("type")].filter(Boolean).join(" · ");
      body.textContent = values.get("body") ?? issue.body;
      mapped.replaceChildren();
      for (const target of data?.targets ?? []) {
        if (target.key.startsWith("custom:") && values.has(target.key)) {
          mapped.append(element("dt", target.label), element("dd", values.get(target.key)));
        }
      }
    }
    displayFields(issue.fields);
    panel.replaceChildren(back, title, meta, body, mapped);
    if (issue.fields) panel.append(jiraFieldPanel(issue, displayFields));
    panel.append(discussion("issue", issue.id, true));
  } catch (error) {
    status.textContent = error.message;
  }
}


const openPageBranches = new Set();

function pageDirectory(scope, activePage, ancestors = []) {
  const directory = element("nav", "", "page-directory");
  directory.setAttribute("aria-label", "Page hierarchy");
  directory.append(element("h2", scope || "Page hierarchy"));
  if (scope && workspaceAccess?.role === "admin") directory.append(spaceSettingsLink(scope));
  const automatic = new Set(ancestors);
  function branch(parent, trail) {
    const list = element("ul");
    const feedback = element("li", "Loading pages…", "tree-feedback");
    list.append(feedback);
    let offset = 0;
    async function load() {
      try {
        const params = new URLSearchParams({ scope, parent, offset: String(offset) });
        const { rows, nextOffset } = await adminRequest("/api/admin/page-tree?" + params);
        if (!list.isConnected) return;
        for (const row of rows) {
          if (trail.has(row.id)) continue;
          const item = element("li");
          const line = element("div", "", "tree-line");
          const link = element("a", row.title);
          link.href = "#page/" + encodeURIComponent(row.id);
          if (row.id === activePage) link.setAttribute("aria-current", "page");
          if (row.child_count) {
            const toggle = element("button", "›", "tree-toggle");
            toggle.type = "button";
            let children;
            function expand(open) {
              toggle.textContent = open ? "⌄" : "›";
              toggle.setAttribute("aria-expanded", String(open));
              toggle.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + row.title);
              if (open) {
                openPageBranches.add(row.id);
                if (!children) {
                  children = branch(row.id, new Set([...trail, row.id]));
                  item.append(children);
                }
              } else {
                openPageBranches.delete(row.id);
              }
              if (children) children.hidden = !open;
            }
            toggle.addEventListener("click", () => expand(toggle.getAttribute("aria-expanded") !== "true"));
            line.append(toggle);
            item.append(line);
            expand(openPageBranches.has(row.id) || automatic.has(row.id));
          } else {
            const leaf = element("span", "▤", "tree-leaf");
            leaf.setAttribute("aria-hidden", "true");
            line.append(leaf);
            item.append(line);
          }
          line.append(link);
          list.insertBefore(item, feedback);
        }
        feedback.replaceChildren();
        if (nextOffset !== null) {
          offset = nextOffset;
          const more = element("button", "Load more", "quiet-button");
          more.addEventListener("click", () => { more.disabled = true; void load(); });
          feedback.append(more);
        } else if (!list.firstElementChild || list.firstElementChild === feedback) {
          feedback.textContent = "No pages here.";
        } else {
          feedback.remove();
        }
      } catch (error) {
        feedback.textContent = error.message;
      }
    }
    void load();
    return list;
  }
  directory.append(branch("", new Set()));
  return directory;
}

async function showPage(id, show) {
  const panel = element("section", "", "page-layout");
  const sheet = element("article", "", "page-sheet");
  const message = element("p", "Loading page…", "meta");
  message.setAttribute("role", "status");
  sheet.append(message);
  panel.append(sheet);
  show(panel);
  let directory;
  async function load(version) {
    const params = new URLSearchParams({ id });
    if (version) params.set("version", version);
    try {
      const page = await adminRequest("/api/admin/page?" + params);
      if (!panel.isConnected) return;
      if (!directory) {
        directory = pageDirectory(page.scope, id, page.ancestors);
        panel.prepend(directory);
      }
      display(page);
    } catch (error) {
      message.textContent = error.message;
    }
  }

  function pagePath(page) {
    const crumb = element("div", "", "page-crumb");
    const all = element("a", "Pages");
    all.href = "#pages";
    const space = element("a", page.scope);
    space.href = "#pages/" + encodeURIComponent(page.scope);
    crumb.append(all, " / ", space);
    return crumb;
  }

  function display(page) {
    disposeEditor();
    const header = element("header", "", "page-header");
    const label = element("h2", page.title);
    const actions = element("div", "", "page-actions");
    if (page.versions.length) {
      const history = element("details", "", "page-history");
      history.append(element("summary", "Version " + page.version + " ▾"));
      const list = element("ul");
      for (const revision of page.versions) {
        const item = element("li");
        const button = element("button", `Version ${revision.version} · ${new Date(revision.published_at).toLocaleString()}`, "quiet-button");
        if (revision.version === page.version) button.setAttribute("aria-current", "true");
        button.addEventListener("click", () => void load(revision.version));
        item.append(button);
        list.append(item);
      }
      history.append(list);
      actions.append(history);
    } else {
      actions.append(element("span", "Source version", "meta"));
    }
    if (page.version === page.latest && workspaceAccess?.role !== "reader") {
      const edit = element("button", "Edit");
      edit.addEventListener("click", () => editPage(page));
      actions.append(edit);
    } else if (page.version !== page.latest) {
      const latest = element("button", "Current page", "quiet-button");
      latest.addEventListener("click", () => void load());
      actions.append(latest);
    }
    if (page.version === page.latest && workspaceAccess?.role === "admin") {
      const trash = element("button", "Move to trash", "quiet-button");
      trash.addEventListener("click", async () => {
        if (!window.confirm("Move this page to trash? Its versions can be restored.")) return;
        trash.disabled = true;
        try {
          const params = new URLSearchParams({ scope: page.scope, id, action: "trash" });
          await adminRequest("/api/admin/space/trash?" + params, { method: "POST" });
          location.hash = "#space-admin/" + encodeURIComponent(page.scope);
        } catch (error) {
          message.textContent = error.message;
          trash.disabled = false;
        }
      });
      actions.append(trash);
    }
    header.append(label, actions);
    const body = element("div", "", "page-body");
    body.innerHTML = page.html;
    message.textContent = "";
    sheet.replaceChildren(pagePath(page), header, message, body);
    if (page.version === page.latest) sheet.append(discussion("page", id, workspaceAccess?.role !== "reader"));
  }

  async function editPage(page) {
    let collaboration;
    let session;
    const syncState = element("p", "Connecting to shared draft…", "meta");
    syncState.setAttribute("role", "status");
    message.textContent = "Opening shared draft…";
    try {
      collaboration = await import("../src/rich-editor.js");
      session = await collaboration.openDraft(page, (data, since) => {
        const params = new URLSearchParams({ id });
        if (since !== undefined) params.set("since", String(since));
        return adminRequest("/api/admin/page-draft?" + params, data ? {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
        } : {});
      }, text => { syncState.textContent = text; });
    } catch (error) { message.textContent = error.message; return; }
    if (!sheet.isConnected || sheet.querySelector(".page-studio")) {
      void session.close();
      return;
    }
    message.textContent = "";
    const form = element("form", "", "page-studio");
    const name = element("input", "", "editor-title");
    name.required = true;
    name.maxLength = 300;
    name.value = page.title;
    name.setAttribute("aria-label", "Page title");
    const toolbar = element("div", "", "editor-toolbar");
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", "Formatting");
    const editor = element("div", "", "page-body editor-body");
    const markdownInput = element("textarea", "", "editor-body editor-source");
    markdownInput.setAttribute("aria-label", "Markdown source");
    markdownInput.value = page.markdown;
    const preview = element("div", "", "page-body editor-body");
    const modes = element("div", "", "editor-modes");
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "Draft view");
    const editorStatus = element("p");
    editorStatus.setAttribute("role", "status");
    let mode = "Write";
    let sourceChanged = false;
    let sourceBase = "";
    const recoveryKey = "hl7-source-draft:" + session.epoch;
    const discardSource = element("button", "Discard source changes", "quiet-button");
    discardSource.type = "button";
    try {
      const recovery = JSON.parse(sessionStorage.getItem(recoveryKey));
      if (typeof recovery?.markdown === "string" && typeof recovery.base === "string") {
        markdownInput.value = recovery.markdown;
        sourceBase = recovery.base;
        sourceChanged = true;
        mode = "Source";
        editorStatus.textContent = "Recovered unapplied Markdown from this tab.";
      }
    } catch {
      // Shared rich-text changes still use PostgreSQL and browser draft storage.
    }
    function clearSourceRecovery() {
      try { sessionStorage.removeItem(recoveryKey); } catch {}
    }
    const richEditor = collaboration.mountEditor(editor, toolbar, "", () => {}, session.doc);
    const sharedTitle = session.doc.getText("title");
    const showTitle = () => {
      const text = sharedTitle.toString();
      if (name.value !== text) name.value = text;
    };
    showTitle();
    sharedTitle.observe(showTitle);
    name.addEventListener("input", () => collaboration.updateDraftTitle(sharedTitle, name.value));
    disposeEditor = () => {
      sharedTitle.unobserve(showTitle);
      richEditor.destroy();
      void session.close();
      disposeEditor = () => {};
    };
    markdownInput.addEventListener("input", () => {
      sourceChanged = true;
      discardSource.hidden = false;
      try {
        sessionStorage.setItem(recoveryKey, JSON.stringify({ markdown: markdownInput.value, base: sourceBase }));
      } catch {
        editorStatus.textContent = "This browser could not save a recovery copy of the source. Keep this tab open.";
      }
    });
    discardSource.addEventListener("click", () => {
      if (!window.confirm("Discard unapplied Markdown changes in this tab?")) return;
      clearSourceRecovery();
      sourceChanged = false;
      editorStatus.textContent = "";
      mode = "Write";
      showMode();
    });

    function draftData() {
      return { title: name.value.trim() || page.title, version: page.version, format: "html", html: richEditor.getHTML() };
    }
    async function renderDraft(draft = draftData()) {
      return adminRequest("/api/admin/page-preview", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
    }
    async function applySource() {
      if (!sourceChanged) return;
      await session.flush();
      const draft = await renderDraft({ ...draftData(), format: "markdown", html: markdownInput.value });
      if (richEditor.getHTML() !== sourceBase) {
        throw new Error("A collaborator changed the draft while you edited the source. Copy your Markdown before reopening Source.");
      }
      richEditor.commands.setContent(draft.html);
      sourceBase = richEditor.getHTML();
      sourceChanged = false;
      clearSourceRecovery();
    }
    function showMode() {
      toolbar.hidden = editor.hidden = mode !== "Write";
      markdownInput.hidden = mode !== "Source";
      discardSource.hidden = mode !== "Source" || !sourceChanged;
      preview.hidden = mode !== "Preview";
      for (const button of modes.children) button.setAttribute("aria-pressed", String(button.textContent === mode));
    }
    for (const next of ["Write", "Source", "Preview"]) {
      const button = element("button", next, "quiet-button");
      button.type = "button";
      button.addEventListener("click", async () => {
        if (next === mode) return;
        for (const control of modes.children) control.disabled = true;
        try {
          if (mode === "Source") await applySource();
          if (next === "Source") {
            const draft = draftData();
            const rendered = await renderDraft(draft);
            markdownInput.value = rendered.markdown;
            sourceBase = draft.html;
            sourceChanged = false;
          }
          if (next === "Preview") preview.innerHTML = (await renderDraft()).html;
          mode = next;
          editorStatus.textContent = "";
          showMode();
        } catch (error) {
          editorStatus.textContent = error.message;
        } finally {
          for (const control of modes.children) control.disabled = false;
        }
      });
      modes.append(button);
    }
    const review = element("button", "Review changes");
    review.type = "submit";
    const cancel = element("button", "Close editor", "quiet-button");
    cancel.type = "button";
    cancel.addEventListener("click", () => display(page));
    const header = element("div", "", "studio-header");
    header.append(cancel, review);
    const dialog = element("dialog", "", "editor-review");
    dialog.setAttribute("aria-label", "Review changes");
    form.append(header, name, toolbar, editor, markdownInput, discardSource, preview, modes, syncState, editorStatus);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      review.disabled = true;
      try {
        if (mode === "Source") await applySource();
        const draftRevision = await session.flush();
        const draft = { ...draftData(), draftRevision };
        const rendered = await renderDraft(draft);
        const compare = element("div", "", "review-columns");
        for (const [label, heading, html] of [["Current page", page.title, page.html], ["Draft", draft.title, rendered.html]]) {
          const version = element("section", "", "page-body");
          version.append(element("h3", label), element("strong", heading));
          const body = element("div");
          body.innerHTML = html;
          version.append(body);
          compare.append(version);
        }
        const actions = element("div", "", "page-actions");
        const keep = element("button", "Keep editing", "quiet-button");
        keep.addEventListener("click", () => dialog.close());
        const publish = element("button", "Publish");
        const publishStatus = element("p");
        publishStatus.setAttribute("role", "status");
        publish.addEventListener("click", async () => {
          publish.disabled = keep.disabled = true;
          try {
            await adminRequest("/api/admin/page?" + new URLSearchParams({ id }), {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(draft),
            });
            dialog.close();
            await load();
          } catch (error) {
            publishStatus.textContent = error.message;
          } finally {
            publish.disabled = keep.disabled = false;
          }
        });
        actions.append(keep, publish);
        dialog.replaceChildren(element("h2", "Review changes"), compare, publishStatus, actions);
        dialog.showModal();
      } catch (error) {
        editorStatus.textContent = error.message;
      } finally {
        review.disabled = false;
      }
    });
    sheet.replaceChildren(pagePath(page), message, form, dialog);
    showMode();
    name.focus();
  }
  await load();
}


async function render() {
  disposeEditor();
  const id = ++drawId;
  const hash = location.hash.slice(1);
  const [route, encodedScope] = hash.split("/");
  const tab = ["admin-tools", "admin-fields"].includes(route) ? "admin" : Object.hasOwn(tabs, route) ? route : "overview";
  title.textContent = tabs[tab];
  content.replaceChildren();
  notice.textContent = "";
  const scoped = workspaceAccess && workspaceAccess.role !== "admin";
  for (const link of document.querySelectorAll(".layout > nav a")) {
    link.hidden = Boolean(scoped && !["#pages", "#admin"].includes(link.hash));
    if (link.hash === "#" + tab) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (tab === "admin") {
    content.append(admin());
    return;
  }
  let scope = "";
  try { scope = decodeURIComponent(encodedScope ?? ""); }
  catch { notice.textContent = "Invalid page or scope."; return; }
  const show = panel => { if (id === drawId) content.replaceChildren(panel); };
  if (scoped && !["page", "pages"].includes(tab)) {
    location.hash = "#pages/" + encodeURIComponent(workspaceAccess.scope);
    return;
  }
  if (tab === "space-admin") {
    if (workspaceAccess?.role === "admin") await showSpaceAdmin(scope, show);
    else content.append(admin());
    return;
  }
  if (toolingToken && tab === "issue") {
    await showIssue(scope, show);
    return;
  }
  if (toolingToken && tab === "page") {
    await showPage(scope, show);
    return;
  }
  if (toolingToken && tab === "pages") {
    content.append(pageDirectory(scoped ? workspaceAccess.scope : scope, ""));
    return;
  }
  if (toolingToken && ["spaces", "projects", "issues"].includes(tab)) {
    await browseImported(tab, scope, show);
    return;
  }
  if (tab === "projects" || tab === "page" || tab === "issue") {
    const signIn = element("a", "Sign in to browse internal content");
    signIn.href = "#admin";
    content.append(signIn);
    return;
  }
  notice.textContent = "Loading workspace…";
  try {
    const data = await api("/api/workspace");
    if (id !== drawId) return;
    notice.textContent = "";
    const sections = {
      spaces: section("Spaces", data.spaces.map((space) => [space.name, space.category]), "No spaces yet."),
      pages: section("Pages", data.pages.map((page) => [page.title, page.space_key, page.body]), "No pages yet."),
      issues: section("Issues", data.issues.map((issue) => [issue.title, `${issue.key} · ${issue.status}`]), "No issues yet."),
    };
    content.append(...(tab === "overview" ? Object.values(sections) : [sections[tab]]));
  } catch (error) {
    if (id === drawId) notice.textContent = error.message;
  }
}

window.addEventListener("hashchange", render);
void render();
