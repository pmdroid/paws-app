# Paws agent guide

Paws runs as a single Bun process by default. Web and worker processes can share a Postgres server. It takes work started from the dashboard's New work form (`POST /api/work`) and, when Linear is connected, delegated Linear issues. It places that work on a paired remote runner, verifies with Closeout, asks questions in the item's Paws session and, for Linear issues, through Linear elicitations, and opens or merges pull requests with a GitHub App token. People sign in with GitHub ([Set up Paws with no issue source](docs/setup-without-an-issue-source.md)). Members link their Linear accounts to delegate issues. `PAWS_SIGN_IN=local` opens a new Paws for one owner on this computer, without sign-in.

The product is Paws. Do not rename it, and do not describe it as a factory.

The loop lives in `src/loop` and is wired from `src/index.ts`. Workspace › Health in the dashboard shows the prerequisite checks. Do not invent the feature while touching a neighboring module. The dashboard in `src/dashboard` is owned separately.

## Dashboard design

Use these design targets for the flow you change. Check current API contracts and permissions first. Keep sample data, role switching and state replay in fixtures.

- Reuse the React components in `src/dashboard/src/client/ui` (including `Toolbar`, `GridRow` and `StatusGlyph`) and the type, colour, radius and shadow tokens in `theme.css`. Keep the light/dark switch. Use compact rows with space on both sides of dividers. Start with `--s-3` for rows and `--s-4` between sections. Let labels wrap on phones.
- Let the breadcrumb name the page. Keep an accessible heading, omit repeated titles and introductions, and retain issue titles, form labels and useful help. Show a short status in words (“Waiting for a slot”) and the action this person can take. Keep secondary details behind a disclosure.
- Every page shows the one status that the server sends with each issue and run (`WorkStatus`, read in bulk in `src/dashboard/src/live/statuses.ts`). Word no state on a page. `client/meaning.ts` alone says how a meaning is called, which color it has and which lane and filter it is in. Nothing decides from a status.
- **Overview** is a personal inbox. An issue is in it only for an open question, a failure or stop that needs a person, an open pull request, or finished work. Agent messages never list, move or mark it. Show the selected transcript beside the list. Issue details start closed at the bottom and expand over the transcript. **Issues** opens on the board with a list option and a Backlog toggle. Filter by Linear project, GitHub repository or local folder. Show Paws work and imported GitHub issues together.
- On an **issue**, show the original description and acceptance criteria while queued, waiting for capacity or starting a VM. Fold them when agent work begins. Respect a manual toggle for that run. Show startup progress and checks outside the conversation. Keep timing, owner, assignee, blockers and costs in Details.
- Give admins and members the same **My settings** overview. Keep **Workspace settings** and **Runners** admin-only. Show each person their own VMs under My settings. Open Findings, Repositories and Costs directly on their data.
- Render settings from installed plugin declarations. Show personal agent sign-in only when members pay. Keep shared keys with admins, project overrides with the project and repository policy in `.agents/paws.yaml` and `.agents/closeout.yaml`. Show effective checks under Repositories. Omit environment agent selectors and runner bindings.
- Enforce access on the server before aggregating. Scope **My costs** to paid usage owned by the viewer, regardless of assignee. Exclude shared project totals and idle runner time from member responses, issue details and CSVs. **Workspace costs** lets admins see everyone’s spend and shared charges.

For changes to markup, CSS or copy, capture a 1440×900 screenshot, compare it with the matching mockup and follow the [dashboard checks](.agents/skills/verify-paws/SKILL.md#browser-verification).

## Run

```sh
bun install
PAWS_SIGN_IN=local bun run paws   # 127.0.0.1:8787, data in ~/.paws
bun run check         # lint, fmt:check, typecheck, test, build:dashboard, links, raw-sql, plugin-names, graphql, knip, knip:production
```

Individual scripts: `lint` (oxlint), `fmt` / `fmt:check` (oxfmt), `typecheck` (`tsc --noEmit`), `test` (`bun test --parallel=4 --timeout=20000 --no-orphans`), `test:area <core|contract|linear|jira|vm|standalone|standalone-slow>` (the tests of one part of Paws, listed in `test/areas.ts`; with no name it prints the areas), `links` (documentation links, orphaned docs and source paths), `raw-sql` (Drizzle SQL template calls outside `src/db`), `plugin-names` (a plugin named in `src/dashboard` or `src/settings`, with a short list of allowed names and why; a plugin declares its own settings, see `docs/plugins.md`), `graphql` (every GitHub and Linear GraphQL document in `packages/plugin-github`, `packages/plugin-linear` and `src/doctor/probe.ts` validated against GitHub's published schema from `@octokit/graphql-schema` and Linear's in `scripts/graphql-schemas/linear.graphql.gz`; refresh Linear's with `LINEAR_API_KEY=… bun scripts/refresh-linear-schema.ts`), `knip` (unused files, dependencies and duplicate exports), `knip:production` (checks files outside the production import graph against the exceptions in `knip.production.json`). CI (`.github/workflows/ci.yml`) runs those on Bun 1.4.4, with tests four files at a time (`bun test --parallel=4`) under `scripts/test-watchdog.ts`, which fails a shard after three minutes without progress and names the files still running; Closeout's `test` check uses `select` with the `bun` runner in `.agents/closeout.yaml`: it runs only the test files whose imports reach a changed file, plus `test/boundaries.test.ts` and `test/empty-catches.test.ts` and any test with a non-literal import, and runs the full suite when a shared file changes. Above 120 selected files, or when the selection can't be proved, it runs the direct tests: tests that import a changed file and same-name tests beside it. Markdown and `docs/` changes don't run it. CI always runs the full suite on PGlite and every proof scenario in `test/proofs`. A pull request that changes only the dashboard client, its screenshot and `scripts/verify-*-ui.ts` scripts, `docs/` or Markdown at the repository root skips the Postgres shards and the `binary`, `apt-repository` and `control-plane-rpm` jobs; the `select-changed-tests` job lists those paths, and any other path runs them. Pushes to `main` always run them.

Tests must not call Linear, GitHub, ACP, or Closeout. Use the fakes exported from each module.

Asynchronous lifecycle tests wait for a completion signal (a promise the code resolves, a fake's recorded call, or a condition polled with `waitFor` from `test/wait-for.ts`), never a fixed sleep or a wall-clock duration bound; `test/empty-catches.test.ts` rejects new `await sleep(` and `Bun.sleep(` calls in test files.

If the checkout contains rules under `.rulecheck/rules`, run `rulecheck test --strict-fixtures` and `rulecheck check --baseline .rulecheck/baseline.json` from the checkout root. Skip both commands when there are no rules.

If Codex on Linux reports `is not a Git checkout` even though `git rev-parse --show-toplevel` prints the checkout root, retry the failing Rulecheck command through the execution tool's per-command approval flow, if available. The workspace sandbox can make Node report `EPERM` after Git exits successfully.

See the verification skill for [pilot and proof scenarios](.agents/skills/verify-paws/SKILL.md#behavioral-proofs), [capacity and GitHub delivery tests](.agents/skills/verify-paws/SKILL.md#load-tests) and [dashboard screenshots](.agents/skills/verify-paws/SKILL.md#browser-verification).

## Layout

| Path                             | Owns                                                                  |
| -------------------------------- | --------------------------------------------------------------------- |
| `src/index.ts`                   | Process composition, startup and shutdown                             |
| `packages/plugin-*`              | The plugins: agents, issue trackers, VMs, exporters and Hoot          |
| `packages/plugin-github`         | GitHub App API, repository access, pull requests, checks and merging  |
| `packages/plugin-tailscale`      | Tailscale setup, keys, joining, previews and device cleanup           |
| `packages/plugin-linear`         | Linear API, tracker, sessions, account links and issue plugin         |
| `src/account-management`         | Dashboard agent accounts, runner bindings and eligibility preview     |
| `src/acp`                        | ACP agents, permissions, worktrees, checkpoints and tool servers      |
| `src/alert-destinations`         | Where alerts of a workspace go: chat and email settings and sending   |
| `src/alerts`                     | Health alerts read from metrics, jobs, outbox and Closeout            |
| `src/agent-sessions`             | Stored agent session snapshots and their object storage               |
| `src/auth`                       | GitHub App credentials and hosted workspace authentication            |
| `src/closeout`                   | Verification gate, reports and independent review                     |
| `src/closeout-spec`              | Closeout policy schema, sessions, retries and evidence approval       |
| `src/code-host`                  | The one active code host and the parts that it may lack               |
| `src/config`                     | Home paths, environment, saved settings, agent and merge settings     |
| `src/configuration`              | Rules for files from the configuration repository, teams included     |
| `src/core`                       | Domain types, states, pure transition() and execution policies        |
| `src/costs`                      | Workspace cost totals and member visibility                           |
| `src/credentials`                | Secret files and sealed secrets                                       |
| `src/dashboard`                  | Dashboard client, server contract and build                           |
| `src/dashboard-links`            | Canonical dashboard paths and links                                   |
| `src/db`                         | Postgres schema, migrations, domain rows, jobs, outbox and writes     |
| `src/decisions`                  | Workspace decisions and repository access choices                     |
| `src/deployment`                 | Deployment configuration, TLS certificates and renewal                |
| `src/doctor`                     | Prerequisite checks for the dashboard and external access probes      |
| `src/evidence`                   | Evidence storage, media, review marks and HTTP routes                 |
| `src/execution-controls`         | Pause, resume, stop and take-over controls                            |
| `src/executions`                 | Durable units of work: claims, retries, ends and their kinds          |
| `src/finding-issues`             | Linear issues filed from pre-existing review findings                 |
| `src/follow-ups`                 | Follow-up work kept in Paws: plan steps and findings, start, dismiss  |
| `src/git`                        | Git commands, credentials, temporary repositories and push transport  |
| `src/git-proxy`                  | Clones and fetches of runners, streamed from the repository host      |
| `src/helper-models`              | Background helpers: provider choice, model calls, monthly token limit |
| `src/host`                       | Sleep, wake and process supervision                                   |
| `src/host-operation`             | Tracking which host operation runs, for the event-loop lag watchdog   |
| `src/http-contract`              | HTTP request and response schemas, validation and OpenAPI generation  |
| `src/infra-costs`                | The daily issue VM cost ledger, priced by each VM plugin              |
| `src/model-prices`               | Token prices from models.dev for turns that report no cost            |
| `src/cost-export`                | Daily cost exports, their buttons and the run history                 |
| `src/install`                    | Agent adapter installation, login and usage probes                    |
| `src/installer`                  | `paws install secrets`: env file reading and the secrets step         |
| `src/intake`                     | Delegation intake, dependencies, ordering and repository readiness    |
| `src/issue-flows`                | Which flow takes an issue, and starting, changing and leaving it      |
| `src/issue-intake`               | Issue provider intake: verified events, dedup, order and authorising  |
| `src/issue-sources`              | Source plugin installs: connect flow, settings, state, identities     |
| `src/item-phase`                 | Current item phase: selection, timing, redaction and text             |
| `src/issue-vm`                   | Issue VMs: records, budget and admission                              |
| `src/journal`                    | Durable journal lines for process and workflow events                 |
| `src/local-repositories`         | Checks of Git folders on this computer, and Paws' safe copies of them |
| `src/loop`                       | Agent turns, `restart()` and `ask()`, Closeout, publication, recovery |
| `src/live-preview`               | Runner live preview: start, owner check, network exposure and stop    |
| `src/metrics`                    | Metrics recorder, per-minute rollups, flush job and series reads      |
| `src/merge`                      | Merge lane: `mergeable(S)`, squash at head S, rebase returns, CI      |
| `src/onboarding`                 | GitHub setup links                                                    |
| `src/probe-collector`            | Helper rule suggestions and code task creation                        |
| `src/plugin-guard`               | Restarts a Paws that a plugin blocks and keeps that plugin off        |
| `src/plugin-packages`            | Plugin package format: build, check and load a package from outside   |
| `src/plugin-settings`            | Saved plugin settings: rows and revisions                             |
| `src/process`                    | Owned child processes and process anchors                             |
| `src/project-context`            | Secret-free text for prompts and notes                                |
| `src/provisioning`               | Remote VM bootstrap, releases, mise and network setup                 |
| `src/public-address`             | Check that an address is on the public internet                       |
| `src/questions`                  | Elicitations, answer authorization, lifecycle and visual review       |
| `src/run-files`                  | Encrypted, chunked run files: transcripts and session snapshots       |
| `src/repository-checks`          | The checks a repository runs on main, for its dashboard page          |
| `src/repository-config`          | Repository configuration, including VM resources and packages         |
| `src/runner-answers`             | Runner answer storage and delivery                                    |
| `src/runner-artifacts`           | Runner artifact storage                                               |
| `src/runner-backend`             | Remote execution backend: agent turns and failover                    |
| `src/runner-bundles`             | Encrypted bundles of a runner's commits, their checks and publication |
| `src/runner-cli`                 | Runner command line entry point and daemon startup                    |
| `src/runner-control`             | Runner HTTP routes, enrollment and runner tokens                      |
| `src/runner-coordinator`         | Runner service composition and the private enrollment address         |
| `src/runner-daemon`              | Runner connection, durable state and work dispatch                    |
| `src/runner-execution`           | Execution broker, jobs, processes, spool and supervisor               |
| `src/runner-health`              | Runner health commands and observations                               |
| `src/runner-health-runtime`      | Runtime health probes on the runner                                   |
| `src/runner-helpers`             | Runner helper commands and their lifecycle                            |
| `src/runner-inputs`              | Runner input storage                                                  |
| `src/runner-journal`             | Runner journal storage and delivery                                   |
| `src/runner-mise`                | Runner tool installation and mise locking                             |
| `src/runner-models`              | Runner model discovery and commands                                   |
| `src/runner-placement`           | Runner eligibility, quotas and placement                              |
| `src/runner-protocol`            | Shared runner command, event and transport contracts                  |
| `src/runner-repositories`        | Repository checkout and preparation on the runner                     |
| `src/runner-repository-access`   | Runner repository credential access                                   |
| `src/runner-repository-commands` | Runner repository commands: storage, delivery, grant and result       |
| `src/runner-results`             | Runner command results and lifecycle                                  |
| `src/runner-runtime`             | Runner agent and runtime installation                                 |
| `src/runner-transcript-config`   | Runner transcript configuration                                       |
| `src/runner-transcripts`         | Transcript persistence, object storage and HTTP access                |
| `src/restart`                    | Restart from the dashboard and stopping the process                   |
| `src/runner-work`                | Runner work command coordination and HTTP routes                      |
| `src/runner-worker`              | Agent turn execution and conversation compaction                      |
| `src/runtimes`                   | Runtime definitions and parsing                                       |
| `src/scheduler`                  | Job scheduling and admission                                          |
| `src/server`                     | HTTP server, route composition and GitHub connection flows            |
| `src/server-status`              | Setup, preview and doctor HTTP contracts                              |
| `src/session-mirror`             | Source plugin session mirror: event delivery and acts sent back       |
| `src/settings`                   | Settings API for agents and merge policy                              |
| `src/shared-storage`             | Shared storage mode: database, envelope key and bucket checks         |
| `src/source-wiring`              | Issue source wiring: session mirror, intake, installs, Linear paths   |
| `src/storage-cleanup`            | Startup sweep of old temporary files; the runner's legacy cleaner     |
| `src/storage-usage`              | Disk use per category under the Paws home, and stored snapshots       |
| `src/network`                    | Direct networking, private addresses and preview URLs                 |
| `src/telemetry`                  | OTLP export: what Paws sends and how the export goes                  |
| `src/tracker-issues`             | New tracker issues: the workspace's place for them, and sending one   |
| `src/vm-hosts`                   | VM hosts: which issue VMs fit on a machine                            |
| `src/vm-provider-checks`         | VM provider key checks: when they run and the latest result kept      |
| `src/webhook-body`               | Bounded webhook request bodies and raw signature checks               |
| `src/workflows`                  | Workflow files, runs, steps, decisions and their dashboard routes     |
| `src/workspace`                  | Workspace membership, integrations, assignments and policies          |
| `src/work-files`                 | Files of work with no issue: attached inputs, agent outputs, routes   |
| `src/work-start`                 | Saving and starting work that needs no issue: approval and repository |
| `src/worktree-checkout`          | Worktree checkout and folder exclusion policies                       |

Import another module only through its `index.ts`. `test/boundaries.test.ts` fails the build otherwise. A new npm dependency is fine; a deep import is not.

Each plugin's source lives in its own folder in `packages/`. GitHub, Claude, Codex, OpenCode, exe.dev, Boat, Hetzner, Linear, Jira, GitHub Issues, Hoot, the cost export and OpenTelemetry don't ship: an admin installs their packages, and nothing in `src` may import them. The only exception is what the runner needs of Claude, Codex and OpenCode, in `src/plugins/index.ts`. `plugin.ts` holds the plugin; `index.ts` is the entry of the npm package, built with `bun src/index.ts plugin build packages/<name>`. `MOVED_PLUGINS` in `src/plugins/shipped.ts` names the only package that may use the ID of a plugin that ships or used to ship. The runner loads the code of Claude, Codex, OpenCode and Tailscale, so `deploy/linux/package.py` puts these four in the runner's archive, with the npm packages in `RUNNER_DEPENDENCIES`. The package build loads what the runner starts and fails when a file or npm package is missing.

`bun run plugin:prepare [name…]` builds, checks and packs the packages that Paws can install, on an unchanged, current `main` with the locked libraries, and prints the publish commands for what isn't on npm yet; it never publishes. `bun run plugin:verify [name…]` compares them with npm afterwards and prints each `release` entry for `MOVED_PLUGINS`. A published version can't be replaced, so a later change needs a new version in the package and its plugin.

The stages of Paws itself (`implement`, `checks` and `review`) stay under named directories inside the plugins module's `builtins/` folder.

A plugin may import files in its own directory, the plugin API at `src/plugins/api.ts`, and external packages. The `plugin-import-boundary` test checks imports and re-exports in CI; dynamic imports and direct require calls must use literal paths. This is an architecture check, not runtime isolation; only install operator-trusted in-process code.

GitHub lives only in `packages/plugin-github`. Like Jira, the package imports only its own files and `src/plugins/api.ts`. Paws uses the installed plugin through the public code host API. Pass process services to `connect` so Paws and the plugin share one publication queue, temporary directory, process owner, journal and metrics. Tests that need GitHub pass the package's code host parts to `startPaws` as `gitHub`.

Like Jira, Linear lives in `packages/plugin-linear` and uses only its own files and `src/plugins/api.ts`. Paws starts the installed issue source and passes host services through its context. No file in `src` imports the package. `test/linear-in-core.test.ts` counts the mentions of Linear in each file outside the package against `test/linear-in-core.json`; a new file or a new mention fails. Put Linear code in the package and name general code for issue sources. Lower a count when you remove mentions; never raise one.

Run the exe.dev plugin adapter by itself with `bun test test/vm-provider-exe-dev.test.ts`. It builds the package and answers exe.dev's commands with `test/fake-exe-dev-api.ts`; no Paws server, database, enrolled runner, account credentials, or cloud VM is needed. Run `bun test test/issue-vm-dispatch.test.ts test/plugin-startup.test.ts` separately for host wiring and restart parity with a disposable database.

VM plugins own provider lifecycle calls, the provider's firewall (`verifyNetwork`, required) and the runner setup strategy; Paws holds no firewall rules and only refuses a VM whose check fails. A remote-exec bootstrap starts and polls the host-bound shared installer; a first-boot bootstrap renders the provider payload from trusted inputs. Paws owns the create claim, deadlines, enrollment, and worker eligibility. A return from installation isn't proof of a registered runner. A create-only payload is immutable for that provider resource during recovery: track the original non-secret issuance reference and expiry, not the bearer or payload, and never boot a recovered VM as if a new token had been installed.

Run `bun run verify:vm-contract --list` for the offline cases, `bun run verify:vm-contract boat` for one provider, or omit the name to include all providers and the host checks. Run every VM adapter and its host wiring with `bun run test:area vm`. The Boat and Hetzner tests default to offline, synthetic provider responses. Boat sets `boat-only` with an empty allowlist at create, and verifies enforcement before runner setup. This blocks public inbound while retaining Boat's authenticated management transport. Hetzner first verifies and attaches the dedicated empty-rule Cloud Firewall, waits for it to apply before boot, and disallows private network attachments. The Hetzner adapter is not a placement option until Paws supplies a host-generated, bounded outbound enrollment flow. Do not send live credentials in startup data or provision a real host as part of the tests.

`src/core` does not open the database and does not talk to Linear. `transition()` is pure and decides the life of work together with its step. `applyWorkItemEvent` in `src/db` is the only writer: it saves the state, the four steps of the run, the event and its jobs in one transaction. Do not add a second state machine.

Only `src/item-phase` works out and words how work is going, and nothing decides with it. A step declares its states and words, and the core words only what no step can. Pages and plugins show the status. A place outside gets only the fields of its own type. `test/words-by-state.test.ts` counts the texts that a file picks by an item state, a wait reason or a step against `test/words-by-state.json`; a new file or a new text fails. Show the status instead, lower a count when you remove texts and never raise one. `test/words-never-steer.test.ts` changes every word and expects the same decisions.

Paws keeps its state in Postgres (PGlite or a server). Migrations are drizzle-kit migrations in `src/db/drizzle-pg/`, append-only and generated from the schema in `src/db/schema-pg/`: change the schema, then run `bun x drizzle-kit generate --name <what_it_does>`. Use a custom migration (`bun x drizzle-kit generate --custom --name <what_it_does>`) with hand-written SQL only for what drizzle-kit can't express: triggers, data backfills. Shipped migrations, their snapshots and journal entries are never edited. The runner's own SQLite stores (`src/runner-journal`, `src/runner-daemon`) open through `openDatabase()` with WAL, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000` and `temp_store=MEMORY`.

Database access goes through Drizzle in `src/db`; new raw SQL is refused by `bun run check`. `bun run raw-sql` fails on Drizzle SQL template calls outside tests and `src/db`. There is no raw SQL: queries live in their owning `src/db` module.

External adapters are async. Database helpers return promises through `db.run()` and `db.transaction()`. Keep transactions short.

Paws works with one runner release: the one it puts on new issue VMs, which is its own release when it is installed from one and the latest published release when it runs from a source checkout (`src/issue-vm/runner-release.ts`). There is no version floor and there are no per-feature runner versions. A VM keeps the runner it was made with, and is deleted at the next sweep once its issue is finished. When the runner of an unfinished issue's VM reports another release, the VM is deleted at the issue's next turn once nothing runs on it, and placement makes a new VM that continues from the saved session (`issue_vm_recycled … reason=runner`). A VM that this Paws made after it moved to its release is kept, so a backend that can only make an older runner doesn't get a new VM at every turn. Nothing speaks an older runner protocol: a Paws update that changes it breaks a turn that is running at that moment, so a release stops work first. Runner code reaches VMs only with a release, and a Paws from a source checkout puts the latest published one on new VMs, so the runner side of a change is released before the Paws change that relies on it.

Webhook handlers fail closed (HTTP 401) until the real HMAC check exists. Do not return 200 for an unverified body.

## Conventions

- TypeScript strict. Public types leave through the module `index.ts`.
- Prefer `import type` for types (`verbatimModuleSyntax`).
- Fakes live next to the interface they implement and are exported from that module. They record calls in memory.
- Identifiers are ULIDs (`src/core/ulid.ts`).
- Use `src/credentials` for encrypted database secrets and local secret files under `~/.paws/secrets` (directory mode `0700`). Never log them, never put them in the agent environment, and never commit them. No GitHub token goes to a runner: during a turn the agent's `gh` reads through Paws over a private socket that ends with the turn, and `hosts.yml` in its `GH_CONFIG_DIR` holds only the placeholder `paws` ([runner enrollment](docs/runner-enrollment.md#what-the-agent-can-read-on-github)).
- A Claude account may pass its own long-lived OAuth token as `CLAUDE_CODE_OAUTH_TOKEN` to its agent process instead of a credentials file. API-key accounts may pass their own account file's key to that agent as `ANTHROPIC_API_KEY` (native Claude) or `OPENAI_API_KEY` (Codex). Native Claude prefers OAuth. A key for another provider goes only to the `https` address in the job's route, and only when the account's key file names that route's provider. Claude then gets it as `ANTHROPIC_AUTH_TOKEN`, with `ANTHROPIC_API_KEY` empty and OAuth left out. OpenCode gets it in a private file that Paws removes after the turn, because its commands inherit its environment. Never log or store these environment values or pass them to tools, hooks or other processes.
- The dashboard is static files under `src/dashboard` so it can ship on its own. The process serves them on localhost at `/dashboard`, and each page reads its own resource (`/api/overview`, `/api/issues`, `/api/questions`, `/api/merge-queue`, `/api/evidence`). A new HTTP route, dashboard page or HTML entrypoint adds its entry to its area's file under `test/dashboard-routes/` (`pages.ts` for dashboard pages and HTML entrypoints, the first path segment after `/api/` for API routes, `other.ts` for the rest) in the same change; `test/dashboard-route-coverage.test.ts` fails on an unmapped route or a stale entry. `bun run verify:ui <dir>` is the dashboard's browser proof.
- Register every new `/api/` method and path in the owning module’s `http-contracts.ts` with a response schema and export it in `HTTP_CONTRACTS`. Use a full path literal so Rulecheck can compare it with the route inventory. Run `bun test test/http-contracts.test.ts` to check all methods, including generated entries. Keep secret-bearing and non-JSON responses out of the spec and document each exception by exact method and path in `test/http-contract-exceptions.ts`.
- Documentation describes the code as it is now. Delete a page that no longer matches instead of keeping it for history; `bun run links` fails on an orphaned doc, a broken local link or an inline `src/...` path that no longer exists. `bun run knip` fails on an unused file, dependency or duplicate export.

## Parallel work

Stay inside the directory your issue owns. Shared files are `src/index.ts` (wire a constructed adapter) and `src/server/serve.ts` (one route branch). Add a module rather than widening an existing one when the work is a new concern (`src/intake`, `src/host`).

Call `transition()`, `enqueueJob()`, and `enqueueOutbox()` from the owner module; do not edit the edge table or the job claim to add a second path.

Use `transition()` for work-item state changes and for the steps `paws/implement`, `paws/closeout`, `paws/pull-request` and `paws/merge`, and `canReportProgress` for activity. Do not add a second state machine.

Send an item back to the agent only with `restart()` and ask a person only with `ask()`, both from `src/loop`. Do not apply `blocking_question` or open a question from anywhere else. Deterministic Closeout steps never run through a model turn. The merge lane squashes only when `mergeable(S)` holds, with expected head S. `[merge] main_moved` decides what a rebased head needs: `"ci"` (default) carries Closeout's acceptance to it and waits for green CI, `"overlap"` merges without a rebase when main touched none of the pull request's files, and `"closeout"` sends it back through Closeout.

The workflow of an issue can hold accepted work back, but it never approves anything. `mayGoOn` in `src/merge` asks it for the exact commit in the transaction that starts the push, the pull request or the merge. A new act on accepted work begins with it too. What a person decided in the workflow lives there only, bound to the commit in the `gives` of its step.

A lifecycle transition records the operation that happened, one event per logical step. An operation that runs no agent turn does not pass through `running`: reusing accepted work applies `closeout_accepted` from the state it waits in, an answered split or a request with nothing to publish applies `answer_completed` from `awaiting_input`, an approval or access answer that continues verification applies `reverify_requested` from `awaiting_input`, an answered Stop applies `answer_stopped`, and a failure in the merge queue applies `work_failed`. No edge enters `planning`; the state stays for stored rows and the dashboard contract.

Repository documentation is for people installing, configuring and using Paws. Read source and tests for implementation details; do not add architecture notes, API contracts, design specs or technical reports. Keep verification procedures in the verification skill. Update an existing user guide first. For a new user guide, add its exact path to the exclusions in `.rulecheck/rules/docs/user-facing-only.rule.ts` and link it from another user guide. Never exempt a directory to bypass the check.

## Executions

An execution is one piece of work that takes time or can fail, such as an agent's turn, a check, a review, a question to the helper, a pull request or a merge. New work of this kind becomes an execution instead of a job or a table of its own.

- **One row.** `execution` in Postgres holds what to do (`kind`, `input`), who allowed it, its limit, its state and its result. The same `key` gives the same execution. Only a retry on purpose makes another one, with the next `number`. A key stands for what its first number asked for (`kind`, `team`, `changes`, `input`). A start that asks something else throws, also when two come at once and also after a retry with other input.
- **One lease.** The job `execution:<id>` is the only lease that a control plane has on it. `starts` goes up with each start, and only the newest start may send, finish or put it off. Save nothing for an execution without `hold` or `send`, which check that in your transaction. They also refuse once the lease or the time ran out. An outcome that is already there still counts after the lease ran out, until somebody else takes the job.
- **One time limit.** `deadlineAt` is fixed when an attempt starts, and a control plane that takes over keeps it. A result that comes later ends as `failed`, or as `unclear` with `changes`. An attempt whose limit passed while Paws was away is one error, and the next attempt goes on by itself unless it has `changes`. A new attempt after an error or a `later` gets new time. What a look finds and what a runner answers count whenever they come, as long as the execution is open.
- **One end for a step.** A step of a workflow also has `endsBy`, over all its looks and tries. `callExecutionSteps` sets it right before the first call of the plugin, and nothing moves it but a wait for the plugin. A waiting row with `looksAt` in the future or with `setupSince` takes none of the four places of its run, and asks for one again under the lock of the run before the next call.
- **One result.** Only `endExecutionSteps` in `src/db/executions.ts` ends an execution. The state, the result, the closed job, the freed VM and the wake-up for whoever asked (`execution.ended`) are one transaction. That wake-up can come twice, so `ended` reads the state and never counts.
- **One turn per work.** Queued work already has its next turn as an execution in `waiting`, without a job, because the scheduler gives it a slot. It is `working` while Paws makes its command, and `holdTurnSteps` in `src/db/turn-executions.ts` lets go of it when the work stops first. Its time starts with the command. `stepLifeSteps` in `src/db/step-life.ts` is the only place that says whether somebody still carries the step on, and a running step that nobody carries on is recovered.

| State       | Meaning                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------- |
| `waiting`   | Waits for its first start, a slot or the next try                                           |
| `working`   | A control plane works on it                                                                 |
| `away`      | A runner has the command. No control plane is needed until it answers or its deadline comes |
| `stopping`  | The runner was asked to save its work and end                                               |
| `done`      | It has a result                                                                             |
| `failed`    | It ended without one                                                                        |
| `cancelled` | Somebody or something stopped it                                                            |
| `unclear`   | It may have changed something outside, and Paws can't tell. A person decides                |

`changes: true` marks an execution that changes something outside of Paws. When its control plane dies, or it fails with an error that isn't `Refused`, it ends as `unclear` instead of running again. So does one that is stopped, fails or runs out of time while its command is out, unless its answer has a result. `merge` and `pull-request` only look at the code host after that, so they start again. A look may not say that the change didn't happen before `deadlineAt`, since the lost request can still land until then. Every execution ends at its third error or its fifth lost control plane. A pull request that Paws put into the code host's own merge queue, or saw in there, is out only when the host says so (`src/merge/leave-queue.ts`). Until then the merge lane waits and asks again before it asks a person, pushes or gives the work back. When something else takes the work out of the merge lane, such as a stop, the same transaction saves a job that asks until the pull request is out. Each call that opens a pull request, marks it ready or merges it first asks `mayGoOn` in `src/merge/flow-wait.ts` whether Closeout and the workflow still let exactly this commit go on. An opening and a merge ask in the transaction that starts the call.

| Kind                    | What it does                                                                 | Code                           |
| ----------------------- | ---------------------------------------------------------------------------- | ------------------------------ |
| `runner`                | A turn, a review or checks on a runner. `work_execution` names the work item | `src/executions/runner.ts`     |
| `merge`, `pull-request` | The two changes at the code host                                             | `src/loop/delivery-kinds.ts`   |
| `step`, `ask`, `look`   | A step of a workflow, a question to the helper, a look on a VM of its own    | `src/workflows/service.ts`     |
| `merged`                | Reads what was merged, for the steps after the merge                         | `src/workflows/merged-step.ts` |

To add a kind:

1. Write an `ExecutionKind`. `run` returns a result, `lookAt` for another call, or a `problem` that no other try can help, each with words in `also`. It can also return `later` with a reason, `unclear`, or `"away"` after `send`. Words in `also` are saved in the same transaction, and the outcome stands when they can't be. It throws `Refused` when another try is no use, `NotSetUp` when its plugin isn't there and `NoRoom` when as many as may already work. `ended` wakes whoever asked.
2. Add it to `kinds` in `src/index.ts`. A kind that keeps a command or a VM beyond `run`, or that only looks after a loss, also needs its hooks in `src/db/execution-kinds.ts`.
3. Start it with `startExecutionSteps` in the transaction that decides on it, with a key that names what it is for.
4. Test a crash before and after the change outside, two control planes at once, a late answer and Stop.

## Code comments

Remove narration, commented-out code and JSDoc. Keep required tooling directives intact. In TypeScript, use `// Why: …` for a non-obvious decision, `// Security: …` for a security constraint, or `// Invariant: …` for a safety condition. For multiple lines use a single block starting with `/* Why: …`, `/* Security: …` or `/* Invariant: …`. In Python use the same labels after `#`. Explain what could go wrong if the code changes. Delete redundant comments instead of labelling them.
