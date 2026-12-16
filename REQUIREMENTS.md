# HL7 Workspace

A Dockerized collaboration and lifecycle management hub for HL7 work groups. Support a journey from discussion and drafting through feedback, governance decisions, and published releases. Use an application-owned data model and API. FHIR specifications can be the subject of the work.

## Identity and administration

- Support organization SSO through OAuth with an identity provider integration. Prefer OpenID Connect where the provider supports it. Map the verified provider payload at `$.badges` to explicitly scoped application permissions.
- Protect global administration. Provide a user console for freezing accounts and denying access immediately, including on existing sessions and live connections.
- Provide people profiles and a directory, space membership, dated work-group roles, and clearly assigned ownership. Record administrative and workflow actions with actor, action, time, and evidence where applicable.
- Give administrators a recent activity view for newly created pages and blog posts. Apply configurable retention by type, including page versions and deleted content in Trash. Define how policy handles published versions cited as decision evidence.
- Offer scoped, revocable agent access through the application API. A demo can use seeded identities in an explicitly isolated mode.

## Spaces, pages, and community

- Support arbitrary space categories, nested page trees, filterable outlines, page kinds, and reading trails. Give pages stable IDs and forward old links after moves or title changes. Support special characters in titles and URLs.
- Support pages and blog posts, Markdown authoring and preview, visual table editing, spreadsheet paste, code blocks, callouts, attachments, and checkboxes in prose or tables.
- Support simultaneous draft editing with presence, cursors, sync, reconnect and tab recovery, plus safeguards for conflicting operations. Publish a stable snapshot while the shared draft stays open. Browse, diff, and link to published revisions.
- Support page discussions, inline comment threads, replies, and mentions. Provide an Inbox for mentions and assigned actions. Support persistent watches for pages and issues.
- Provide templates, typed properties, reusable excerpts and published section embeds, including same-page excerpt references with cycle detection. Support configurable formatting and behaviors with scoped styling.
- Embed live query results for pages, issues, forms, responses, and action items. Allow assigned actions with due dates and completion from the page or Inbox.
- Provide a page-level S3 file interface using admin-managed connections to approved buckets and prefixes. Resolve credentials on the server and authorize each list and download.

## Trackers and lifecycle

- Allow trackers to span spaces. Give trackers their own issue keys, fields, and workflows. Support issue creation from trackers, pages, and prefilled feedback links, plus assignees, labels, custom fields, sub-tasks, comments, and links to pages or specification passages.
- Provide server-paged issue lists, filters, sorting, status counts, saved searches, CSV, and bulk edits. Reuse lists in search and page embeds. Include Kanban boards and agile release tracking for UTG.
- Support shared workflow and field definitions, role-gated transitions, contextual forms, and validation. Let users propose dispositions separately from approved decisions. Cite exact published minutes and support batch motions with review of concurrent edits.
- Provide reusable application-native forms with prefilling, conditional questions, calculated values, validation, and filtered response browsing.
- Support scheduled workflow automation and TypeScript extension hooks. Treat Groovy or Jira script compatibility as a decision that depends on real migration examples and required behavior.
- Support agenda preparation, co-edited minutes, attendance by quarter, dated membership, and recorded motions. Cover implementation guide proposals, scope and publication reviews, FMG/TSC decision workflows, local ballot exercises, and Connectathon tracks, system sign-up, and reports.

## Search, events, and analytics

- Index pages, blog posts, issues, and form descriptions. Support workspace and space search, structured filters, autocomplete, relative dates, and saved queries. Enforce visibility in search.
- Deliver live updates and scoped event subscriptions. Provide email via SMTP or a provider API for mentions, watch updates, rollups, and form submissions.
- Provide work-group dashboards for meeting preparation, decision flow, and changes awaiting application. Include resolution time, reopenings, votes, editing, and readership with simulated activity identifiable separately.
- Support browser SQL on Parquet, a data dictionary for application-owned datasets, editable charts, shareable reports, page embeds, and authorized exports.

## Import and operations

- Import selected Confluence spaces, pages, trees, templates, and available files. Convert supported macros, reconstruct editable tables, rewrite links, exclude unauthorized content, and report fidelity gaps.
- Import and refresh Jira data with stable issue keys, comments, available workflow history, and links. Protect local edits and report unresolved references.
- Ship a reproducible Docker setup with migrations, demo seeding, health checks, import audits, and a verified backup and restore path.
- Implement application-level limits by actor and operation plus edge-level limits. Document CDN and WAF compatibility, especially for live editing, streamed events, uploads, and application callbacks.
- Provide a protected in-flight request view with elapsed time, status, route, and shared request IDs across the edge, application, database diagnostics, and background workers. Support targeted cancellation where the execution layer supports it. Track slow requests, failures, and saturation.
- Establish security monitoring and a dependency, image, and patch release pipeline.


## Performance and scale

- Design for at least 1,000 concurrent active users on a documented deployment. Define concurrency through a representative mix of browsing, searches, issue updates, live subscriptions, and simultaneous editing. Include a burst scenario in which many participants join the same meeting page.
- Set and verify p95 response-time, error-rate, and live-edit propagation targets for the agreed workload. Record database size, CPU, memory, connection limits, and network conditions with each result.
- Keep interactive work responsive during imports, indexing, scheduled automation, and notification delivery. Bound expensive queries and database connections. Measure request queueing and resource saturation during load tests.
- Rolling application upgrades must preserve acknowledged draft edits, pending edits held in browser recovery, and the ability to reconnect across replicas. Review and publish must use a specific shared draft revision. A newer edit must invalidate an older publish review without deleting the draft.
- Test a rolling replacement with multiple people editing the same draft. Check that users reconnect and converge, in-progress edits remain recoverable, and the published revision stays separate from later draft edits.
- Verify sustained and peak load before claiming the capacity target is met. Document bottlenecks and the infrastructure needed to reproduce the results.
## Proposed delivery order

1. **Foundation** — Docker, application-owned PostgreSQL schema, verified sessions, authorization, global administration, and operational request controls.
2. **First end-to-end workflow** — create a space, draft and publish a page, file an issue from the page, move it through a validated workflow, and cite the published revision.
3. **Collaboration and delivery** — co-editing, comments, watches and email, full-text search, boards, releases, and external file connectors.
4. **Migration and governance** — Jira and Confluence import, work-group workflows, events, retention, analytics, and automation extensions.

The identity provider and sample badge payload, Jira script compatibility requirements, retention defaults, and target deployment environment are inputs to implementation. The HAPI-specific references in the supplied requirements describe outcomes this project can deliver through its own search, audit, API, and operational components.
