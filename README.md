# HL7 Workspace

The local scaffold runs PostgreSQL 17 with pgvector, a Node.js TypeScript API, and a separate Nginx UI. The UI is published on loopback. The database and API are available to the Compose services over the container network.

## Run locally

1. Install Docker with Compose. If needed, copy `.env.example` to `.env` in this directory.
2. Set `ADMIN_TOOLING_TOKEN` in `.env` to a randomly generated value of at least 32 characters. An empty value disables the tooling API.
3. Run `docker compose up --build -d --wait db server ui` from this directory. The command waits for the UI, API, and pgvector health check before it returns.
4. Open [HL7 Workspace](http://127.0.0.1:8090). Open **Admin**, sign in with the token, then open **Tools** and select **Seed demo workspace**. The same seed is available through `docker compose exec server node src/tooling/seed.ts`.

The seed writes synthetic work groups, pages, and issues in one transaction. Re-running it skips existing records. `/api/health` checks database connectivity and whether the vector extension is installed. The schema is initialized when the database volume is first created. The volume persists across normal Compose restarts.

## Jira and Confluence configuration

Put `JIRA_BASE_URL`, `JIRA_PAT`, `CONFLUENCE_BASE_URL`, and `CONFLUENCE_PAT` in the local, Git-ignored `.env`. Compose passes them only to the server container. **Check connectors** reports whether each pair is configured. It makes no outbound requests and does not validate or display credentials.

Open **Admin → Tools → Source imports** and choose Confluence or Jira. The lists refresh from the source systems when Tools opens. Select one or more Confluence spaces by checkbox or choose a Jira project from the dropdown. The record limit and offset apply to each selection. **Preview source** fetches records and shows a sample without saving. **Import to workspace** writes the batch to an Admin-only PostgreSQL collection. Use the displayed next offset to continue. The default batch is 50 and the maximum is 500. Re-importing the same source records updates them by upstream ID. Imports are durable PostgreSQL jobs. A separate worker or the embedded Compose worker processes them, and the job ID is valid across API instances.

These connectors target Atlassian Data Center REST APIs with bearer PATs. Use the HTTPS base URLs, including the application context path where applicable. Confluence imports current pages with storage-format content, ancestry, and version metadata. Jira imports issue keys, summaries, descriptions, statuses, and parent references. The Admin review lists the most recent 100 records and shows Markdown previews for Confluence pages once normalized. The import collection is private to the tooling API because upstream PAT visibility can include restricted records. Attachments, older revisions, Jira changelogs, interactive Confluence macro behavior, and publication to the public workspace are separate work.

The workspace views display local demo data without sign-in. A shared or public deployment requires the identity and access controls described in [REQUIREMENTS.md](REQUIREMENTS.md).

## Local controls

| Command | Effect |
| --- | --- |
| `docker compose up --build -d --wait db server ui` | Build and start PostgreSQL, the API, and the local Nginx UI. |
| `docker compose ps` | Show container and health status. |
| `docker compose logs --follow --tail 100` | Follow recent logs. Ctrl+C exits the log viewer. |
| `docker compose restart db server ui` | Restart the local services. |
| `docker compose stop db server ui` | Stop the local services and keep database data. |

## Optional public HTTPS

Local testing uses HTTP on loopback. For a public test deployment, point a DNS hostname at the Docker host and allow inbound TCP ports 80 and 443. Set `PUBLIC_HOSTNAME` and `ACME_EMAIL` in `.env`, then run `docker compose -f compose.yaml -f compose.https.yaml up --build -d`. The HTTPS entrypoint exposes the workspace publicly once the certificate is issued. Use synthetic data while workspace reads are anonymous.

Certbot obtains a certificate using the HTTP-01 webroot challenge and checks for renewal twice a day. The edge Nginx serves the challenge during bootstrap, enables HTTPS once the certificate appears, and reloads when the certificate changes. The certificate and challenge files use separate persistent volumes. Keep the HTTP port reachable for renewals. Use one certificate volume per public hostname.

`docker compose -f compose.yaml -f compose.https.yaml stop edge certbot` stops the public edge and Certbot while leaving the loopback setup running. Use `docker compose -f compose.yaml -f compose.https.yaml logs --tail 100 edge certbot` to inspect issuance or reload errors.

## Imported content and internal publishing

Sign in through **Admin** to see imported content in **Spaces**, **Projects**, **Pages**, and **Issues**. Each view reloads the stored records when opened. Use **Admin → Tools → Source imports** to fetch changes from Jira or Confluence. The **Normalize imported pages** action converts older Confluence imports in batches. New imports retain the original storage content and save a Markdown copy. Headings, formatting, tables, and code blocks are converted. Interactive macros and attachment references may need manual editing.

Open a page and choose **Edit**. **Write** supports rich paste, headings, links, tables with row and column controls, lists, quotes, code, and undo/redo. **Source** edits the Markdown directly. Use **Preview** or **Review changes** before publishing. **Publish** saves an internal revision, and the version menu opens previous snapshots. On first publish, version 1 captures the source and version 2 captures the edit. Re-imports refresh the source record while published revisions remain available.

## Space administration

Sign in as a workspace administrator and open **Spaces → Space settings**. Create a labeled **Reader** token to grant page viewing in that space or an **Editor** token to grant viewing and publishing. The token is shown once. The recipient signs in through **Admin** using the token and sees the assigned space. Revoke tokens from Space settings. These are scoped access credentials. An editor can publish pages but cannot manage permissions or trash. Local spaces can be removed from anonymous demo views with the visibility setting. Imported space content is internal.

Use **Move to trash** on a page to hide it from both the tree and direct reads. Restore it from **Space settings → Trash** with its version history. Moving a parent to trash leaves its children accessible as top-level entries until that parent is restored.

## Discussions and Jira fields

Open a page or issue and use **Discussion** to comment or reply. A reply can start from another reply. Page readers can view the thread and page editors can post. Issue discussions currently use administrator access. Comments stay inside HL7 Workspace.

Re-import a source batch to add comments to previously imported records and refresh Jira field metadata. Confluence comment replies retain their hierarchy. Jira comments remain top-level unless Jira supplies an explicit parent. Imports preserve authors and dates when the source supplies them, and re-importing updates source comments by ID while keeping local replies. Preview requests do not fetch comments or edit metadata.

Open an imported issue and expand **Jira fields and mappings**. Use **Required fields** to inspect requirements from the issue type's create metadata and the current issue's edit screen. Unavailable metadata is shown as unknown, including when the PAT lacks permission to see an edit screen. Choose an existing destination or create a named custom field. The mapping applies to the Jira project and displays source values on issue detail pages. It does not update Jira or enforce Jira's rules on local issue creation.

Open **Admin → Fields** to browse project-wide source fields and mapping configuration. Select an imported Jira project, then filter by field name, source ID, destination, or required status. **Use locations** shows the issue types and links to the imported issues where the field was observed. Counts represent imported issues. The catalog refreshes when the tab opens and includes fields discovered on later imports. Saved mappings apply to existing and future imported issues in that project.

## Shared drafts and restarts

Open **Edit** on the same page in two authenticated browser sessions to edit its shared draft. The editor merges rich-text and title changes and saves them to PostgreSQL. While disconnected, the editor keeps a browser recovery copy and resumes sync when the API returns. Markdown source changes apply to the shared draft when you switch modes or review. Unapplied source changes can be recovered in the same browser tab. If someone edits the shared content while you edit its source, the editor asks you to reconcile those changes before applying your source.

**Review changes** syncs pending edits and captures the draft revision. **Publish** rejects a review if the shared draft has changed and preserves the draft for another review. Publishing saves an internal snapshot while leaving the shared draft open. The API exposes readiness at `/api/ready` and drains in-flight requests on shutdown. Shared drafts were tested across a restart of the single local API. Availability during rolling replacement requires multiple ready replicas and is a separate deployment test.

## Scalable deployment

Use the Helm chart to configure API, UI, and worker replicas and deploy or roll back an upgrade. See the [rolling deployment guide](deploy/ROLLING-UPGRADES.md).
