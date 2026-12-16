# Rolling deployments

Run one Helm release per namespace on a Kubernetes cluster. Each replica is an individual container in a pod. The API replicas share PostgreSQL and stay stateless between requests. The UI replicas serve a bundled client and proxy to the API Service. Worker replicas claim durable import jobs from PostgreSQL. A worker that loses its database connection loses its job lock. Another worker can process that batch from the beginning. Imported records, comments, and the completed job status commit together.

## Prerequisites

- A Kubernetes cluster with room for one extra pod per role during replacement. Use multiple worker hosts to protect against a host outage. The chart spreads each role across available hosts and accepts per-role node selectors.
- PostgreSQL reachable by every replica. Use a primary endpoint with failover if database maintenance also needs to preserve service. The database must support pgvector. The first migration enables the extension when it is absent, so use credentials with the required database permissions or enable it in advance.
- Two registry image references accessible to the cluster. Build from `server/` and `ui/`, publish the images, then use their immutable digest references during deployment. Kubernetes pulls images on its nodes, so locally built Compose images do not automatically appear there.
- Secrets in the deployment namespace. Set `PGHOST`, `PGPORT` as needed, `PGDATABASE`, `PGUSER`, and `PGPASSWORD` in `hl7-workspace-db`. Use a direct or session-pooled PostgreSQL endpoint because workers hold session advisory locks. Set `ADMIN_TOOLING_TOKEN` in `hl7-workspace-admin`. Optionally set the Jira and Confluence URLs and PATs in `hl7-workspace-connectors`. Set `secrets.migration` to a separate Secret with migration credentials if your runtime user lacks schema privileges.

## Configure and deploy

Copy `helm/values.yaml` as a starting point or supply a smaller values file with only overrides. Typical overrides are:

```yaml
images:
  server: registry.example.org/hl7-workspace/server@sha256:<published-digest>
  ui: registry.example.org/hl7-workspace/ui@sha256:<published-digest>
api:
  replicas: 3
  nodeSelector: {}
ui:
  replicas: 2
  nodeSelector: {}
worker:
  replicas: 2
  nodeSelector: {}
ingress:
  enabled: true
  className: nginx
  host: workspace.example.org
  tlsSecret: workspace-tls
```

The default is two API pods, two UI pods, and one worker. Replica counts are independent of physical node counts. If using an ingress, its controller and TLS Secret must already exist. Without an ingress or LoadBalancer, use a port-forward for a smoke test. Leave enough PostgreSQL connections for the API and worker pool limits, one additional API and worker during a surge, and migration connections.

Run from the repository root with Helm 3:

```sh
helm upgrade --install workspace ./deploy/helm --namespace workspace --create-namespace --values rollout-values.yaml --atomic --timeout 5m
kubectl rollout status deployment/workspace-api --namespace workspace --timeout=5m
kubectl rollout status deployment/workspace-ui --namespace workspace --timeout=5m
kubectl rollout status deployment/workspace-worker --namespace workspace --timeout=5m
```

For Helm 4, use `--rollback-on-failure` in place of `--atomic`. The migration Job runs first with a database advisory lock. The Deployments allow one surge pod and keep `maxUnavailable: 0`. New API pods must pass readiness before replacement proceeds. The edge allows time for endpoint propagation before draining. The API stops accepting connections and gives in-flight HTTP requests time to finish. Workers stop claiming new jobs and can finish their current batch within their termination grace. If a worker is forcibly stopped, its unfinished batch becomes claimable again and any incomplete transaction rolls back.

To upgrade, update the two image references and run the same Helm command. To rotate Secret values, also change `rollout.revision` to replace pods that read credentials from the environment. Database migrations must be additive while the old image can still serve or be rolled back. A workload rollback does not revert the database schema. Use `helm history workspace --namespace workspace` and `helm rollback workspace <revision> --namespace workspace --wait --timeout 5m` when operator-directed rollback is needed.

## Verify availability

Before certifying zero downtime, run traffic through the real ingress while rolling the API, UI, and worker Deployments. Check readiness errors, active users' draft convergence, publish review conflicts, queued imports, and upstream latency. Draft state is held in PostgreSQL and pending edits recover from the browser. Keep database and ingress availability under test too.

The read-only probe in `rolling-smoke.mjs` checks HTTP and readiness continuously during a rollout. Set `WORKSPACE_TEST_DRAFT_ID` and `WORKSPACE_TEST_TOKEN` to include a protected draft check. Start the probe before upgrading.

```sh
node deploy/rolling-smoke.mjs https://workspace.example.org 120
```

Compose remains the supported local development entry point. The chart deploys the application roles and connects to an existing database. It does not operate PostgreSQL failover or patch the cluster infrastructure.
