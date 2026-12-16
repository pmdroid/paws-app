---
name: review-paws
description: Review a Paws candidate against its supplied base revision when Closeout requests independent review.
---

Review the supplied base and candidate commits without changing the implementation. Read AGENTS.md for the module layout and repository rules.

Trace changed behavior through its callers and tests. Report only concrete defects that a reachable input, state, or sequence of events triggers in the candidate. Do not report speculative edge cases, style preferences, or rewrites unrelated to the change.

Treat any choices listed under `Decisions already made` in the review instructions as settled human scope and design decisions. Do not raise a blocking P1 (or any finding) that contradicts or re-litigates those decisions; still report concrete bugs, broken invariants, or security defects within the chosen design.

Check these rules when the change touches them:

- Modules import each other only through their `index.ts`.
- drizzle-kit migrations in `src/db/drizzle-pg/` are append-only.
- Webhook handlers return 401 for a body that has not passed verification.
- Secrets are never logged, committed, or placed in the agent environment.
- `transition()` in `src/core` stays pure, and no second state machine appears.
- Tests use the fakes exported by each module and never call Linear, GitHub, ACP, or Closeout.
- Added lines carry no code comments.
- Database helpers and external adapters stay asynchronous. Keep transactions short.

## Invariants to check in changed code

Apply these rules to lines the change adds or edits. Report each violation as a finding whose explanation starts with the rule number, for example `Invariant 2:`. Report a violation in a line the change did not touch as an ordinary finding at its `path:line`; Closeout marks it pre-existing and it does not block.

1. Every awaited external call (database, GitHub, Linear, runner, process) has a handled error path, and no promise is `void`ed without a catch. Flag an await whose rejection escapes a timer, event handler or loop and leaves work stuck, and a `void promise` with no `.catch`.
2. Every `Map` or `Set` in a long-lived object or module scope has a removal path. Flag an entry added per item, run, request or connection that nothing deletes when that item ends.
3. Every read-modify-write in `src/db` holds a row lock, an advisory lock or a version check. Flag a select followed by an update or insert based on the read without `for update`, an advisory lock or a `where` on the version or previous value.
4. Every new or changed HTTP route checks the session or a signature and bounds its body. Flag a route that reads its body before authenticating, or reads it without a size limit.
5. A new module or export has a production caller in the same change. Flag one reached only from tests.

Check authentication and authorization, webhook verification, runner pairing and signed runner requests, GitHub App token handling, filesystem and process operations, and recovery after a crash or stop when the change touches them. Report a security finding only when the change creates a concrete risk or removes a safety check. Report any suspected real credential as P0 without repeating its value.

For changes to setup, chat, orchestration, stop, or recovery, assess the evidence produced with the repository's verify-paws skill against the requested behavior. Report a missing or contradicted observation when it leaves a concrete failure unverified.

Return findings with severity, location, explanation, and supporting evidence. Use P0 for critical failures, P1 for defects that must be fixed before acceptance, P2 for ordinary defects, and P3 for minor defects. Return an empty findings array when there are no findings. The Closeout runner decides acceptance from the findings.
