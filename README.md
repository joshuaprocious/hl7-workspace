# HL7 Workspace

The local scaffold runs PostgreSQL 17 with pgvector, a Node.js TypeScript API, and a separate Nginx UI. The UI is published on loopback. The database and API are available to the Compose services over the container network.

## Run locally

1. Install Docker with Compose. If needed, copy `.env.example` to `.env` in this directory.
2. Set `ADMIN_TOOLING_TOKEN` in `.env` to a randomly generated value of at least 32 characters. An empty value disables the tooling API.
3. Run `docker compose up --build -d --wait db server ui` from this directory. The command waits for the UI, API, and pgvector health check before it returns.
4. Open [HL7 Workspace](http://127.0.0.1:8090). Open **Admin → Tooling**, enter the token, and select **Seed demo workspace**. The same seed is available through `docker compose exec server node src/tooling/seed.ts`.

The seed writes synthetic work groups, pages, and issues in one transaction. Re-running it skips existing records. `/api/health` checks database connectivity and whether the vector extension is installed. The schema is initialized when the database volume is first created. The volume persists across normal Compose restarts.

## Jira and Confluence configuration

Put `JIRA_BASE_URL`, `JIRA_PAT`, `CONFLUENCE_BASE_URL`, and `CONFLUENCE_PAT` in the local, Git-ignored `.env`. Compose passes them only to the server container. **Check connectors** reports whether each pair is configured. It makes no outbound requests and does not validate or display credentials. Discovery and import operations are future work.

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
