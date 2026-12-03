---
title: API
---

# HTTP API

The interactive OpenAPI document is served from `/docs` by the API process. It is the authoritative
source for request bodies, response schemas, operation ids, and current status codes. This page
maps the supported resources and cross-cutting behavior.

## Public and protocol endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Process and database liveness; returns 503 when the database is down. |
| `GET /readyz` | Readiness probe with the same version and database status shape. |
| `POST /webhooks/github` | Signed GitHub App delivery ingress. |
| `POST /mcp` | Streamable HTTP MCP endpoint. |
| `GET /.well-known/oauth-protected-resource/mcp` | MCP protected-resource discovery. |
| `/auth/*` | Web login, callback, logout, and loopback-only development login. |
| `/oauth/*` | Facility's MCP authorization server when interactive OAuth is configured. |

The preview origin also reaches the API process, but it accepts only preview routes. Facility
rejects attempts to use that origin as another control-plane host.

## Organization and access

- `/v1/me` returns the resolved principal and effective membership.
- `/v1/org` reads or updates organization settings.
- `/v1/members` and `/v1/members/:userId` manage membership.
- `/v1/roles` and `/v1/roles/:roleId` manage roles.
- `/v1/keys` and `/v1/keys/:keyId` create, list, and revoke API keys.

Organization-administration endpoints reject project-scoped keys. Key plaintext is returned only
at creation; store it as a secret.

## GitHub installations and projects

- `/v1/github/installations` lists installations visible to kickstart.
- `/v1/github/installations/:installationId/repos` lists repositories available to an
  installation.
- `/v1/projects` creates and lists projects.
- `/v1/projects/:projectId` reads, updates, or deletes a project.
- `/v1/projects/:projectId/repos` lists or connects repositories.
- `/v1/projects/:projectId/repos/:repoId` removes a repository connection.
- `/v1/projects/:projectId/kickstart/preview` detects and renders the proposed contract.
- `/v1/projects/:projectId/kickstart` opens the configuration pull request.

Repository connections are organization- and installation-bound. A project-scoped key requesting
another project receives 404 rather than a distinguishable authorization error.

### Disconnect a repository

`DELETE /v1/projects/:projectId/repos/:repoId` requires `repos:write` and returns
`200 { "ok": true }`. It is a scoped no-op if that connection is already absent;
send `Idempotency-Key` to replay the same request safely. It never deletes or
modifies the upstream GitHub repository, branches, issues or pull requests.

The transaction removes the connection and its derived GitHub mirror rows:
issues, PRs, branches, reviews, checks and CI events. Webhook receipts retain their
payload and project attribution but lose the repository reference; pending receipts
are marked processed with `repository_disconnected`. Bound receipt processing keeps
the original project and repository IDs through mirror and trigger lookups, so
queued, replayed or in-flight deliveries cannot target a later connection. Detached
receipts are ignored without overwriting their cancellation state. The `repo.removed` audit event
continues to record the operation. Reconnecting and synchronizing rebuilds current
GitHub data, not necessarily every historical CI observation.

Removing a primary promotes the oldest remaining connection (ID breaks creation-time
ties). Removing the sole connection leaves an empty project. No placeholder is
required. Update the primary's `.facility.yml` and agent catalog before new work.

`409 repository_in_use` leaves all data unchanged when the repository has any
retained Facility story (including archived history), the project has any workspace
not in `destroyed` state, or another foreign-key dependency remains. Workspaces can
contain related checkouts even without a story directly referencing that repository.
Resolve their lifecycle or arrange an explicit history migration; this endpoint
never removes conversations, turns, artifacts or volumes. Project archival alone
does not resolve these dependencies. This is not a history-transfer endpoint.

Readers receive 403. Project-scoped keys cannot use another project, and an ID
belonging to a different project is never deleted. The route/body schema and
permission are unchanged; no database migration or additional provider credentials
are required. Unlink does not revoke already issued GitHub tokens or App access;
credential revocation remains a separate operator action.

## Agents and stories

- `/v1/projects/:projectId/story-agents` lists the catalog and schedule status.
- `/v1/projects/:projectId/story-agents/:agentName` reads an agent or proposes an update PR.
- `/v1/projects/:projectId/project-skills` lists valid repository-installed skills and their source
  commit. It is inventory only; it does not install or upgrade skills.
- `/v1/projects/:projectId/workspace-stories` lists or starts stories.
- `/v1/projects/:projectId/workspace-stories/:storyId` returns the story bundle and ordered
  timeline of turn, Git, artifact, attention, and GitHub evidence. `?evidence=none` omits the
  bounded `events` and `timeline` for readers that page evidence separately.
- `/v1/projects/:projectId/workspace-stories/:storyId/messages` queues a shared-conversation
  message.
- `/v1/projects/:projectId/workspace-stories/:storyId/conversation` pages durable messages.
  Each message carries `author` (person, GitHub login, schedule, API client, or agent), the
  `turn` it belongs to (agent, engine, model, state), and `content.kind`: `final_response` for
  agent responses recorded separately from progress, `combined_transcript` for older agent
  messages stored before that separation, `text` otherwise. Newest-first pages add `related`
  (older messages completing a run present on the page), `has_more` and `next_cursor`.
- `/v1/projects/:projectId/workspace-stories/:storyId/input-files` lists private file metadata
  (`GET`, `projects:read`) or prepares one upload (`POST`, `workspaces:execute`).
  `/:fileId/content` accepts a bounded binary `PUT` with a single-file, ten-minute
  `x-facility-file-token` capability, or downloads verified bytes (`GET`, `workspaces:read`).
  `DELETE /:fileId` requires `workspaces:execute`; explicit `?resume=true` can wake compute
  for physical cleanup. See [story input files](../guides/story-input-files.md) for limits,
  retention and the `attachment_ids` message field. Uploading never queues an agent.
- `/v1/projects/:projectId/workspace-stories/:storyId/timeline` pages the evidence timeline
  newest first with an opaque `before` cursor; agent events are summarized, not raw.
- `/v1/projects/:projectId/workspace-stories/:storyId/turns/:turnId/activity` pages one run's
  readable activity (progress messages, tools, commands, results, lifecycle) with bounded text.
- `/v1/projects/:projectId/workspace-stories/:storyId/turns/:turnId/events/:seq` returns one
  stored engine event in full.
- `/v1/projects/:projectId/workspace-stories/:storyId/turns/:turnId/cancel` cancels active work.
- `/v1/projects/:projectId/workspace-stories/:storyId/attention/:attentionId/retry` retries an
  attention item.
- `/v1/projects/:projectId/workspace-stories/:storyId/attention/:attentionId/dismiss` dismisses it.

Start and message bodies contain their own `idempotency_key` for story-level deduplication. The
request can also use the HTTP `Idempotency-Key` behavior described below.

### Read-only text consultations

All paths below are under `/v1/projects/:projectId/workspace-stories/:storyId/consultations`:

| Method/path | Purpose | Permission |
| --- | --- | --- |
| `GET /options` | Fresh API-text agent capability and connected source commits; no inference. | `workspaces:execute` |
| `GET /` | Saved history with `limit`/`offset`, total and billing status. | `projects:read` |
| `GET /:consultationId` | One durable result and immutable snapshot metadata. | `projects:read` |
| `POST /` | Record an idempotent paid consultation intent; returns 202. | `workspaces:execute` |
| `POST /:consultationId/cancel` | Cancel before start or request cancellation after submission. | `workspaces:execute` |
| `GET /:consultationId/handoff` | Draft text from a succeeded, confirmed result; no execution. | `projects:read` |

Monetary amounts require `costs:read`; write receipts always redact amounts so a cached response
cannot restore an earlier permission. GET responses are private/no-store. Bodies reject actor,
provider and model overrides. Supply the options' `expected_agent_hash`, `expected_catalog_sha`,
configured `agent`, bounded `message`, exact `sources` and `idempotency_key`; the header/body key
must agree. Queued intent, provider attempt, billing certainty and native implementation remain
separate. See [MCP consultation behavior](mcp.md#consult-without-workspace-actions) for limits,
configuration, uncertainty and the explicit handoff.

### Versioned plans and interactive decisions

The story bundle includes `plans`. All paths below are under
`/v1/projects/:projectId/workspace-stories/:storyId/plan`:

| Method and suffix | Behavior | Permission |
| --- | --- | --- |
| `GET /` | Current plan/state, bounded pending requests and keyset-paged plan/decision history. | `projects:read` |
| `GET /revisions/:revision` | One immutable earlier plan and its scope/provenance. | `projects:read` |
| `GET /repositories` | Scoped repository names for the plan picker; `q`, `limit`, `offset`. No repository administration or GitHub refresh. | `projects:write` |
| `POST /` | Propose an immutable revision with expected revision and server-resolved repository/agent snapshots. | `projects:write` |
| `POST /decisions` | Request approval or rejection of exact plan/decision revisions; return an expiring browser link. | `projects:write` |
| `GET /decisions/:requestId` | Review the requested plan and issue a session-bound confirmation proof when still pending. | Interactive user with `projects:write` |
| `POST /decisions/:requestId/confirm` | Atomically record a decision, consume the request, increment decision revision and append evidence. | Interactive user with `projects:write` |

All three POST bodies require `idempotency_key` matching `Idempotency-Key`. Proposals accept
only text, selected repository/agent names, expected revision and optional exact source message;
actors, digests and scope snapshots are server-owned. Reads are database-only. Proposal resolution
refreshes the authorized agent catalog and preserves the exact observed source commit, even if
another refresh later replaces the projection. The observed repository identity is rechecked under the topology lock before recording the plan; network resolution does not hold ledger locks.

Interactive routes require the normally verified browser cookie and reject any Authorization
header, including a valid OAuth bearer with that same user's cookie. Confirmation proofs are
short-lived, bind the existing session and full target/intent, and never appear in URLs or evidence.
The confirm body accepts only proof and idempotency key. The interactive guard and proof check run
before the HTTP replay hook; current membership and revisions are checked again in the write
transaction. Expired, consumed, cross-session or superseded requests cannot create another receipt.

Plan and receipt history is retained, including on repository disconnect conflicts. These records
do not change execution permissions, dispatch turns, activate project policy or establish delivery
acceptance. The recorded method is `interactive_session`, not a claim to prove human presence.

### External integrations

The existing story GET includes `lifecycle`: effective phase/activity, GitHub issue
state and freshness, persisted completion/archive/deletion facts, and exact scoped
`workspace.sites` public origins. It is a read-only observation, not a registration
policy, runtime readiness check or proof of production deployment.

`story.integrationState` is a small namespaced JSON object stored in Facility's
database, retained across sleep, archive and soft deletion. It has a 16 KiB limit
and must never contain secrets. `PATCH .../:storyId/integration-state` requires
`stories:write` and accepts `{ namespace, expected_revision, value }`. Read the
revision from `story.integrationStateRevision`; a conflict returns 409. Null removes
one namespace, preserving others. State writes do not trigger lifecycle events.

The worker sends coarse `facility.story.updated` / `facility.workspace.updated`
repository-dispatch notifications to each project's primary repository. A workflow
on the default branch can subscribe; no matching workflow is normal. Events carry
identity, not URLs or credentials. Consumers fetch the latest story, reconcile
idempotently and save their state. Delivery is durable/retried and may duplicate
or coalesce intermediate changes; GitHub acceptance is not workflow completion.
See the [integration contract](https://github.com/theam/facility/blob/main/docs/story-integrations.md)
for payloads, persistence, failure recovery, permissions and worker operation.

## Automatic delivery review

Read the saved project policy at GET `/v1/projects/:projectId/workflow-policy`. Send the full
policy to the existing review and confirm routes as an interactive project and repository
configuration writer. Omit `reviewCycle` to leave automatic review off. When configured, the
object takes `builderAgent`, `reviewerAgent` and `timeoutMinutes` from 1 to 120. Optional
`requiredPullLabel` must be present on every required PR. `requiredChecks` contains up to 40
entries with `repository` and check `name`. The cycle has no budget of its own: each of its
turns counts against the project budget like any other agent turn.

GET `/v1/projects/:projectId/workspace-stories/:storyId/workflow` and
`facility_get_story_workflow` expose the same optional cycle, including waiting, review,
correction, human review and decision required states. Each report retains its exact PR set,
the plan/policy revisions, the Reviewer manifest hash and, in `publication`, the review Facility
left on each pull request or why GitHub refused it. Read the
[setup and migration guide](../concepts/agents-as-code.md#automatic-delivery-review) before enabling it.

## Environments, previews, and lifecycle

- `/v1/projects/:projectId/workspace-stories/:storyId/environment` returns provider inspection,
  metrics, and cursor-paged environment events.
- `/environment/clean-setup` forces the setup and optional seed commands in the retained worktree.
- `/environment/browser-test` runs the declared check and records artifacts.
- `/preview/:service/open` creates a one-time authenticated preview handoff.
- `/:storyId/suspend`, `/:storyId/archive`, and `/:storyId/restore` apply reversible lifecycle
  operations.
- `DELETE /v1/projects/:projectId/workspace-stories/:storyId/workspace` destroys the durable
  workspace after explicit confirmation.

The delete body must contain `confirm: true` and an `idempotency_key` identical to the
`Idempotency-Key` header. See the [lifecycle reference](lifecycle.md) before exposing this operation
in another client.

## Costs, budgets, operations, and delivery

- `/v1/projects/:projectId/costs` returns cost and usage analysis.
- `/v1/projects/:projectId/budget` reads or updates the monthly project budget. Its committed amount
  includes measured turn usage, open reservations and settled title charges; a reservation is an
  estimate, not a provider invoice or a hard limit on an already running call.
  The costs and observability usage series describe native agent turns; title API calls have
  a separate durable ledger and contribute to the monthly budget, without creating synthetic turns.
- `/v1/projects/:projectId/overview` returns the operator entry point: running and queued turns,
  open attention with the action each accepts, pull requests waiting for review, recent results,
  backlog counts, recorded workspace states, and permission-gated agent spend and budget. It reads
  persisted state only and never wakes a workspace. See [Read the project overview](../guides/project-overview.md).
- `/v1/projects/:projectId/attention` lists the project's notices newest first: agents waiting for a
  reply and failed, interrupted, or unstarted runs, each with its story and the action it accepts.
  It accepts `status` (`open`, `resolved`, `all`), repeatable `kind`, `q`, and `limit`/`offset`
  pagination, and returns open/resolved counts and kind facets. See
  [Read every notice](../guides/project-overview.md#read-every-notice).
- `/v1/projects/:projectId/observability` returns operational events and summaries.
- `/v1/projects/:projectId/backlog` returns the unified backlog: mirrored issues that nobody has
  started, stories, and open pull requests, one item per unit of work, each with its derived work
  phase (`not_started`, `in_progress`, `attention`, `review`, `done`, `archived`), the reason for
  that phase, live agent activity, the recorded workspace state, open attention, assignees from
  GitHub and Facility, and links. It accepts `q` (a ticket number such as `#42` or words), repeatable
  `phase`, `label`, `assignee` (`me`, `unassigned`, `user:<id>`, `github:<login>`) and
  `repository` filters, `sort` (`priority`, `updated`, `created`), and `limit`/`offset` pagination
  over the whole filtered set. Reading it never inspects a workspace provider.
- `/v1/projects/:projectId/github/sync` requests immediate mirror reconciliation.
- `/v1/projects/:projectId/audit` returns project audit events.

Unavailable provider pricing is represented explicitly and must not be interpreted as zero.

The fallback price book includes `claude-opus-5-5`, `claude-sonnet-5-5`,
`claude-opus-5`, and `claude-fable-5-1`, using the
[published Anthropic rates](https://platform.claude.com/docs/en/about-claude/pricing)
verified on 2026-09-29. These entries use standard global API pricing and
5-minute cache writes, not fast mode, batch, regional premiums, or 1-hour cache
writes. A valid engine-reported cost takes precedence over this fallback.
An enabled budget still blocks an unpriced model or a project over its limit.
Interrupted, failed or canceled turns with incomplete usage return `state: "unconfirmed"` in budget responses.
Their usage rows have `priced: false`, `source: "unpriced"`, and a nullable cost or a measured
lower bound. New agent and title-generation model calls are blocked until complete retained
usage is reconciled or an authorized administrator explicitly disables budget enforcement.
Raising the limit, resolving attention, and a new calendar month do not clear uncertainty.
An open reservation stranded on a terminal turn also remains unconfirmed until accounting recovery.
Title API attempts use scoped request identities and exclusive claims to prevent duplicate jobs
from repeating provider calls. Their charges are recorded even when enforcement is disabled.
Missing or malformed usage, a lost response, or an expired started attempt remains unconfirmed;
an expired unstarted attempt is unbilled. Valid measured zero is preserved as zero.
Final receipts must belong to the same attempt and cannot erase previously observed usage.
The API-call ledger and title publication commit atomically; retries of a settled attempt cannot
publish or charge it twice. Title and consultation API-call receipts do not have a public manual-settlement endpoint.

### Reconciling retained turn charges

Turn usage exposes `usageComplete` independently of `priced`. A successful call on an
unlisted model can have complete token counts but no known monetary charge. It still
blocks an enabled budget, including when the budget is enabled later. It is not a
zero-cost call or necessarily an interrupted turn. Historical confirmed rows and
successful usage linked to a succeeded turn are backfilled as complete; other
legacy evidence remains conservatively incomplete. Late partial reports cannot
replace a complete unpriced measurement.

`GET /v1/projects/:projectId/costs?unpriced_only=true` lists unresolved native-turn
records across history by default (`from`/`to` can narrow it). Results remain bounded
by `limit` (maximum 500). Settle a batch and query again to find remaining records.
`usageComplete: true` with `priced: false` indicates missing pricing; `false` indicates
incomplete or unverified usage. Budget uncertainty can also come from API-call ledger
records or reservations, so an empty native-turn list does not establish a known bill.

For a terminal native turn, an administrator with **both** `budgets:write` and
`costs:read` can submit the final provider charge:

```http
POST /v1/projects/:projectId/costs/:turnId/settlement
Idempotency-Key: receipt-reconciliation-1
Content-Type: application/json

{"cost_cents": 12.5, "reference": "provider-final-receipt-123"}
```

The reference is a bounded receipt identifier, not a place for API keys or full
invoice contents. This is an explicit financial attestation: submit the final
charge, not an estimate. Zero is valid only when the provider confirms zero.
The receipt and `usage.settled` audit event commit atomically, and the charge counts
in the month it is settled. A matching replay is a no-op even with a new idempotency
key; a different receipt/amount or an already confirmed automatic bill returns 409.
New inference, token fabrication and rewriting confirmed charges are not allowed.
Partial token evidence remains partial even when its final bill is known. Only the
last unresolved charge clearing removes the block; exhausted limits still apply.

Apply the additive `0020_usage_certainty.sql` migration and upgrade API and worker
together before using manual receipts. Older API schemas do not recognize the
new `manual` source. Historical settlement auditing includes the previous lower
bound, final charge, administrator identity and receipt reference.
Recovered usage is counted when it is settled, as with live-worker accounting; reconciliation does not double-charge
already settled rows. The periodic worker retries available journals without waking compute.
Updating the catalog does not reprice persisted turns or change agent defaults.

## Authentication and authorization

Protected routes accept a browser session, a Facility API key as a Bearer token, or an MCP access
token where applicable. Every request resolves one organization principal and checks route-level
permissions. Project routes verify both organization ownership and optional key project scope.

## Idempotency

Authenticated `POST`, `PATCH`, `PUT`, and `DELETE` routes accept `Idempotency-Key` from 8 through 200
characters. The key is scoped to principal, method, and path and retained for 24 hours.

- The same key and body replay the original status and JSON response with
  `idempotency-status: replayed`.
- The same key with a different body returns `idempotency_key_reused`.
- A concurrent request returns `idempotency_in_progress` and `retry-after: 1`.
- An uncertain committed outcome is sealed as `idempotency_outcome_indeterminate` rather than
  automatically repeated.

Use a random key per logical mutation and reuse it only to retry that exact operation.

## Pagination, errors, and request ids

List operations use route-specific cursor or `limit`/`offset` parameters. Generic page limits are
1–200 with a default of 100. Conversation and environment events return cursors so clients can
continue without refetching the entire history.

Errors use:

```json
{
  "error": {
    "code": "not_found",
    "message": "Project not found",
    "details": {}
  }
}
```

Common codes include `validation_error`, `unauthorized`, `forbidden`, `not_found`, `conflict`,
`invalid_reference`, and `bad_request`. Unknown server failures are masked as `internal_error`.
Every response includes `x-request-id`; include it in support and log searches.

Long-running work is represented by persisted turns and events rather than an open HTTP request.
Start and message operations normally return 202, after which clients poll the story or
conversation without creating duplicate work.

Timeline entries expose `source`, `type`, optional `turn_id`, structured `data`, `occurred_at`, and
`observed_at`. Consumers should render unknown event types generically so later evidence additions
remain backward compatible.
