# Paws agent guide

Paws runs as a single Bun process by default. Web and worker processes can share a Postgres server. It takes delegated Linear issues, places that work on a paired remote runner, verifies with Closeout, asks questions through Linear elicitations, and opens or merges pull requests with a GitHub App token.

The product is Paws. Do not rename it, and do not describe it as a factory.

The loop lives in `src/loop` and is wired from `src/index.ts`. Workspace › Integrations in the dashboard shows the prerequisite checks. Do not invent the feature while touching a neighboring module. The dashboard in `src/dashboard` is owned separately.

## Run

```sh
bun install
bun run paws          # 127.0.0.1:8787, data in ~/.paws
bun run check         # lint, fmt:check, typecheck, test, build:dashboard, links, raw-sql, graphql, knip, knip:production
```

Use the verification skill for behavioral proofs. Run `bun run links` for documentation changes.

Tests must not call Linear, GitHub, ACP, or Closeout. Use the fakes exported from each module.

Asynchronous lifecycle tests wait for a completion signal (a promise the code resolves, a fake's recorded call, or a condition polled with `waitFor` from `test/wait-for.ts`), never a fixed sleep or a wall-clock duration bound; `test/empty-catches.test.ts` rejects new `await sleep(` and `Bun.sleep(` calls in test files.

If the checkout contains rules under `.rulecheck/rules`, run `rulecheck test --strict-fixtures` and `rulecheck check --baseline .rulecheck/baseline.json` from the checkout root. Skip both commands when there are no rules.

If Codex on Linux reports `is not a Git checkout` even though `git rev-parse --show-toplevel` prints the checkout root, retry the failing Rulecheck command through the execution tool's per-command approval flow, if available. The workspace sandbox can make Node report `EPERM` after Git exits successfully.

## Conventions

- TypeScript strict. Public types leave through the module `index.ts`.
- Prefer `import type` for types (`verbatimModuleSyntax`).
- Fakes live next to the interface they implement and are exported from that module. They record calls in memory.
- Identifiers are ULIDs (`src/core/ulid.ts`).
- Use `src/credentials` for encrypted database secrets and local secret files under `~/.paws/secrets` (directory mode `0700`). Never log them, never put them in the agent environment, and never commit them. One exception: each agent turn on a runner may read a read-only GitHub installation token for the task's repository from `hosts.yml` in its own `GH_CONFIG_DIR`, never `GH_TOKEN` or `GITHUB_TOKEN`; Paws revokes it when the turn ends and keeps it out of everything it stores or posts ([runner enrollment](docs/runner-enrollment.md#the-agents-read-only-github-token)).
- A Claude account may pass its own long-lived OAuth token as `CLAUDE_CODE_OAUTH_TOKEN` to its agent process instead of a credentials file. An API-key account's turns may likewise read its own key, from the account home's API-key credential file, in that agent's one allowlisted variable: `ANTHROPIC_API_KEY` (Claude), `OPENAI_API_KEY` (Codex), `XAI_API_KEY` (Grok) or `OPENROUTER_API_KEY` (OpenCode); a Claude OAuth token wins over an API key. These are the allowed exceptions to keeping secrets out of the agent environment: never log or store them, and never put them in another process's environment.
- The dashboard is static files under `src/dashboard` so it can ship on its own. The process serves them on localhost at `/dashboard`, and each page reads its own resource (`/api/overview`, `/api/issues`, `/api/questions`, `/api/merge-queue`, `/api/evidence`). A new HTTP route, dashboard page or HTML entrypoint adds its entry to its area's file under `test/dashboard-routes/` (`pages.ts` for dashboard pages and HTML entrypoints, the first path segment after `/api/` for API routes, `other.ts` for the rest) in the same change; `test/dashboard-route-coverage.test.ts` fails on an unmapped route or a stale entry. `bun run verify:ui <dir>` is the dashboard's browser proof.
- Documentation describes the code as it is now. Delete a page that no longer matches instead of keeping it for history; `bun run links` fails on an orphaned doc, a broken local link or an inline `src/...` path that no longer exists. `bun run knip` fails on an unused file, dependency or duplicate export.

## Parallel work

Stay inside the directory your issue owns. Shared files are `src/index.ts` (wire a constructed adapter) and `src/server/serve.ts` (one route branch). Add a module rather than widening an existing one when the work is a new concern (`src/intake`, `src/host`).

Call `transition()`, `enqueueJob()`, and `enqueueOutbox()` from the owner module; do not edit the edge table or the job claim to add a second path.

Use `transition()` for work-item state changes and `canReportProgress` for activity. Do not add a second state machine.

Send an item back to the agent only with `restart()` and ask a person only with `ask()`, both from `src/loop`. Do not apply `blocking_question` or open a question from anywhere else. Deterministic Closeout steps never run through a model turn. The merge lane squashes only when `mergeable(S)` holds, with expected head S. `[merge] main_moved` decides what a rebased head needs: `"ci"` (default) carries Closeout's acceptance to it and waits for green CI, `"overlap"` merges without a rebase when main touched none of the pull request's files, and `"closeout"` sends it back through Closeout.

A lifecycle transition records the operation that happened, one event per logical step. An operation that runs no agent turn does not pass through `running`: reusing accepted work applies `closeout_accepted` from the state it waits in, a completed plan applies `answer_completed` from `awaiting_input`, an approval or access answer that continues verification applies `reverify_requested` from `awaiting_input`, an answered Stop applies `answer_stopped`, and a failure in the merge queue applies `work_failed`. No edge enters `planning`; the state stays for stored rows and the dashboard contract.

Repository documentation is for people installing, configuring and using Paws. Read source and tests for implementation details; do not add architecture notes, API contracts, design specs or technical reports. Keep verification procedures in the verification skill. Update an existing user guide first. For a new user guide, add its exact path to the exclusions in `.rulecheck/rules/docs/user-facing-only.rule.ts` and link it from another user guide. Never exempt a directory to bypass the check.

## Dashboard design

Before changing markup, CSS or copy under `src/dashboard/src/client`, follow the existing dashboard components. Use the dashboard tokens for colours, font sizes, radii and shadows. Capture a 1440x900 screenshot and compare it with the matching mockup.

## Code comments

Remove narration, commented-out code and JSDoc. Keep required tooling directives intact. In TypeScript, use `// Why: …` for a non-obvious decision, `// Security: …` for a security constraint, or `// Invariant: …` for a safety condition. For multiple lines use a single block starting with `/* Why: …`, `/* Security: …` or `/* Invariant: …`. In Python use the same labels after `#`. Explain what could go wrong if the code changes. Delete redundant comments instead of labelling them.
