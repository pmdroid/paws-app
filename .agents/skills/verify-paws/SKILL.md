---
name: verify-paws
description: Verify Paws behavior in disposable local instances with scripted ACP agents, fake providers, PGlite/Postgres, Git worktrees and browser proofs. Use for orchestration, access, runner, recovery and dashboard changes.
---

# Verify Paws

State a falsifiable claim before running commands: given the person's action and any injected failure, which visible result, tracker activity, evidence record and Git ref should follow?

Read `AGENTS.md`, `package.json`, the changed source and its relevant tests. Source and executable assertions define current behavior. Discover scenarios from `test/proofs/`, focused probes from `test/local/`, and browser drivers from `scripts/verify-*-ui.ts`; inspect a driver's arguments and prerequisites before invoking it. Do not reconstruct implementation contracts from old documentation.

## Isolation and prerequisites

Use Linux with Bun 1.4.4 or newer, Git, Python 3, OpenSSL and GNU `timeout`. Browser proofs need Playwright's Chromium installed. Check required executables and locked dependencies before the first drive. After a failed drive, recheck its prerequisite and process health before retrying; reset a wedged fixture rather than continuing against it.

Run launchers with `bun --no-env-file` so a repository `.env` is not loaded. `scripts/throwaway-environment.ts` creates an explicit credential-free environment with temporary HOME, KYOTOAGENT_ROOT, PAWS_HOME, Git configuration, XDG directories and disabled desktop secret access. The proof and local launchers use it. For a standalone probe, read its environment setup first and use that helper when it needs isolation. Install missing locked dependencies with temporary HOME and KYOTOAGENT_ROOT together.

Use fake Linear and GitHub providers and the scripted ACP agent for automated tests. Only the explicitly authorized live trial below contacts a model provider. Never drive the installed Paws service, a personal workspace or an existing agent login. The control-plane fixtures use PGlite/Postgres; runner-owned journal and daemon stores may use SQLite. Preserve evidence outside temporary homes and directories the launcher removes.

## Issue providers

Run `bun run verify:issue-contract --list` for the adapters, `bun run verify:issue-contract jira` for one, or omit the name for all. The tests use synthetic deliveries and credentials. For the host checks, run `bun --no-env-file test test/issue-intake.test.ts test/issue-sources.test.ts test/source-wiring.test.ts`. Use `bun run verify:proof fake-issue-provider` to trace an issue through a question answered in Paws and a simulated pull request.

## Core recovery

Run the [core checks](#core-checks) from the checkout root. The focused run uses a throwaway home and requires every selected suite to pass without skips. F18 checks the transition table. F45 checks startup decisions. F57 pairs every work state with each VM state and with no VM, starting with both power requests. Reopen the store for two sweeps offline and two with a simulated driver. Check the work state, exact provider calls, power and active billing intervals. Separate cases check interrupted operations across their deadlines, all 15 VM progress phases and stale progress.

```sh
bun --no-env-file .agents/skills/verify-paws/matrix.ts --core
bun --no-env-file .agents/skills/verify-paws/matrix.ts --core F07 F09 F45 F57
```

For the local delivery journey, use a simulated VM host with real Paws runners, Git and a browser. Run each command in a fresh evidence directory. The first accepts through the dashboard. The second interrupts acceptance after the branch write and before the database receipt. Paws must recover the receipt on startup before anyone opens the change.

```sh
bun --no-env-file run build:dashboard
PAWS_EVIDENCE_DIR=$(mktemp -d) bun --no-env-file .agents/skills/verify-paws/live.ts --scripted --lifecycle
PAWS_EVIDENCE_DIR=$(mktemp -d) bun --no-env-file .agents/skills/verify-paws/live.ts --scripted --recover
```

Inspect the printed directory for `submitted.png`, `diff.png`, `accepted.png` and `accepted.json`. The first VM must sleep and pass the retention sweep before acceptance. Compare the reviewed head with the accepted branch and the fresh checkout. Check that the dependent ran once, both VMs were deleted, both runners were revoked and each VM had one closed usage interval. The receipt must survive two Paws restarts.

### Core checks

Choose the [workflow IDs](matrix.md) to run. Shared suites run once.

| ID  | Paws decision                                                                                                                                | Focused tests                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| F01 | Concurrent starts of one saved proposal create one session and one queued run.                                                               | [work-start.test](../../../test/work-start.test.ts)                                                                                                                                                                                                                                                                                                                                                                                              |
| F06 | Admit independent work, respect competing reservations and record startup timing.                                                            | [scheduler-admission.test](../../../test/scheduler-admission.test.ts), [metrics-startup.test](../../../test/metrics-startup.test.ts)                                                                                                                                                                                                                                                                                                             |
| F07 | Release dependents only after a qualifying outcome, including an explicit no-change decision on the current run.                             | [states.test](../../../src/core/states.test.ts), [item-order-native.test](../../../test/item-order-native.test.ts)                                                                                                                                                                                                                                                                                                                               |
| F09 | Check owner acceptance, duplicate requests and recovery of a written branch.                                                                 | [standalone-accepted-change.test](../../../test/standalone-accepted-change.test.ts), [local-delivery.test](../../../test/local-delivery.test.ts)                                                                                                                                                                                                                                                                                                 |
| F14 | Authorize pause and resume against the current workspace and work item.                                                                      | [execution-controls.test](../../../test/execution-controls.test.ts)                                                                                                                                                                                                                                                                                                                                                                              |
| F15 | Fence stale restarts and roll back the handoff when admission fails.                                                                         | [transactional-restart-pglite.test](../../../test/transactional-restart-pglite.test.ts)                                                                                                                                                                                                                                                                                                                                                          |
| F16 | Retain runner ownership until cancellation is reconciled, including after reopening the store.                                               | [runner-cancel-pending.test](../../../test/runner-cancel-pending.test.ts)                                                                                                                                                                                                                                                                                                                                                                        |
| F18 | Reject illegal transitions and prevent delayed failures from replacing a newer result.                                                       | [workflow-matrix.test](../../../test/workflow-matrix.test.ts), [transition.test](../../../test/transition.test.ts), [terminal-finalization.test](../../../test/terminal-finalization.test.ts)                                                                                                                                                                                                                                                    |
| F19 | Queue the next question until the open question is answered.                                                                                 | [question-lifecycle.test](../../../test/question-lifecycle.test.ts)                                                                                                                                                                                                                                                                                                                                                                              |
| F21 | Refuse answers from another workspace or for an already answered question.                                                                   | [question-answer-route.test](../../../test/question-answer-route.test.ts)                                                                                                                                                                                                                                                                                                                                                                        |
| F22 | Record Stop from a pending question and release only confirmed no-change outcomes.                                                           | [lifecycle-history.test](../../../test/lifecycle-history.test.ts), [item-order-native.test](../../../test/item-order-native.test.ts)                                                                                                                                                                                                                                                                                                             |
| F28 | Validate review independence against trusted policy and invalidate evidence after checkout exclusions change.                                | [gate.test](../../../src/closeout/gate.test.ts)                                                                                                                                                                                                                                                                                                                                                                                                  |
| F29 | Distinguish interrupted and cancelled reviews and reject empty verdicts after a refused read.                                                | [review-retry.test](../../../test/review-retry.test.ts)                                                                                                                                                                                                                                                                                                                                                                                          |
| F30 | Retry verification on the recorded head after a transient failure. Resume implementation only when the candidate is missing.                 | [defer.test](../../../src/db/defer.test.ts), [loop.closeout-stall.test](../../../test/loop.closeout-stall.test.ts)                                                                                                                                                                                                                                                                                                                               |
| F35 | Reconcile a lost merge reply and guard a second merge by head and base.                                                                      | [host-merge.test](../../../test/merge/host-merge.test.ts)                                                                                                                                                                                                                                                                                                                                                                                        |
| F43 | Handle competing recovery workers, fence late results and preserve owner questions.                                                          | [runner-lease-downtime.test](../../../test/runner-lease-downtime.test.ts), [queued-run-recovery.test](../../../test/queued-run-recovery.test.ts), [transient-faults.recovery.test](../../../test/transient-faults.recovery.test.ts), [run-takeover-race.test](../../../test/run-takeover-race.test.ts), [runner-turn-resume.test](../../../test/runner-turn-resume.test.ts)                                                                      |
| F44 | Re-enter verification from eligible states and preserve the merge position on restart.                                                       | [transition.test](../../../test/transition.test.ts), [recovery.test](recovery.test.ts), [recovery.test](../../../src/core/recovery.test.ts)                                                                                                                                                                                                                                                                                                      |
| F45 | Recover once across repeated starts and competing sweeps. Preserve pending resumes and reconcile unresolved merges.                          | [recovery.test](recovery.test.ts), [recovery.test](../../../src/core/recovery.test.ts), [transactional-restart-pglite.test](../../../test/transactional-restart-pglite.test.ts), [workflow-recovery-matrix.test](../../../test/workflow-recovery-matrix.test.ts), [workflow-scenarios.test](../../../test/workflow-scenarios.test.ts), [state.test](../../../src/db/state.test.ts)                                                               |
| F46 | Reject unavailable models and stale catalogs when choosing a runner.                                                                         | [runner-model-placement.test](../../../test/runner-model-placement.test.ts)                                                                                                                                                                                                                                                                                                                                                                      |
| F47 | Ignore stale VM generations and reconcile late create and wake results before reuse.                                                         | [issue-vm-lifecycle.test](../../../test/issue-vm-lifecycle.test.ts), [issue-vm-replace.test](../../../test/issue-vm-replace.test.ts), [issue-vm-delete.test](../../../test/issue-vm-delete.test.ts), [issue-vm-create-budget.test](../../../test/issue-vm-create-budget.test.ts), [issue-vm-advance.test](../../../test/issue-vm-advance.test.ts)                                                                                                |
| F48 | Recover publication after an interruption and reject a late result for a lost runner.                                                        | [publication-recovery-sweeps.test](../../../test/publication-recovery-sweeps.test.ts), [runner-fault-matrix.test](../../../test/runner-fault-matrix.test.ts)                                                                                                                                                                                                                                                                                     |
| F50 | Count agent cost deltas once and attribute active time to agent and verification work.                                                       | [agent-usage.test](../../../test/agent-usage.test.ts), [awake-cap.test](../../../src/db/awake-cap.test.ts)                                                                                                                                                                                                                                                                                                                                       |
| F56 | Check local folder eligibility before handoff.                                                                                               | [standalone-local-folder-checks.test](../../../test/standalone-local-folder-checks.test.ts)                                                                                                                                                                                                                                                                                                                                                      |
| F57 | Reconcile power, provider calls and billing after reconnecting. Check lost replies, all 15 VM progress phases and readiness before dispatch. | [issue-vm-enrollment.test](../../../test/issue-vm-enrollment.test.ts), [issue-vm-provider-progress.test](../../../test/issue-vm-provider-progress.test.ts), [recovery.test](recovery.test.ts), [issue-vm-start-wait.test](../../../test/issue-vm-start-wait.test.ts), [issue-vm-lifecycle.test](../../../test/issue-vm-lifecycle.test.ts)                                                                                                        |
| F60 | Recover interrupted verification and preserve work, files and deliveries after killing a worker.                                             | [interrupted-verification.test](../../../src/db/interrupted-verification.test.ts), [defer.test](../../../src/db/defer.test.ts), [process-loss.test](../../../test/process-loss.test.ts), [runner-closeout-restart.test](../../../test/runner-closeout-restart.test.ts)                                                                                                                                                                           |
| F68 | Isolate a failed recovery, retry on takeover and keep question and command jobs alive through a one-hour outage.                             | [recovery-isolation.test](../../../src/db/recovery-isolation.test.ts)                                                                                                                                                                                                                                                                                                                                                                            |
| F69 | Ask once after repeated worker loss and resume once after the answer.                                                                        | [process-loss.test](../../../test/process-loss.test.ts), [restart-hold.test](../../../test/restart-hold.test.ts), [interrupted-verification.test](../../../src/db/interrupted-verification.test.ts)                                                                                                                                                                                                                                              |
| F70 | Distinguish obsolete checks and lost starts from live jobs during recovery.                                                                  | [runless-recovery.test](../../../src/db/runless-recovery.test.ts), [loop.reviewer-park.test](../../../test/loop.reviewer-park.test.ts), [run-takeover-race.test](../../../test/run-takeover-race.test.ts), [queued-run-recovery.test](../../../test/queued-run-recovery.test.ts), [runner-slot-admission.test](../../../test/runner-slot-admission.test.ts)                                                                                      |
| F71 | Save the finished turn and its verification checkpoint atomically.                                                                           | [turn-checkpoint.test](../../../test/turn-checkpoint.test.ts)                                                                                                                                                                                                                                                                                                                                                                                    |
| F72 | Hold queued work for a person, free the slot and put its VM to sleep after five minutes. Resume once or cancel on answer.                    | [question-before-first-run.test](../../../test/question-before-first-run.test.ts), [issue-vm-dispatch.test](../../../test/issue-vm-dispatch.test.ts), [spend-budget.test](../../../src/loop/spend-budget.test.ts)                                                                                                                                                                                                                                |
| F73 | Keep stopped blockers visible and scope the answer to the dependent and attempt.                                                             | [stopped-blockers.test](../../../test/stopped-blockers.test.ts)                                                                                                                                                                                                                                                                                                                                                                                  |
| F74 | Resume a missing-runner hold on VM readiness while preserving sign-in and capacity limits.                                                   | [runner-setup-hold-queue.test](../../../test/runner-setup-hold-queue.test.ts)                                                                                                                                                                                                                                                                                                                                                                    |
| F75 | Recover unfinished Closeout steps without losing a live check or masking a new verdict.                                                      | [interrupted-verification.test](../../../src/db/interrupted-verification.test.ts), [closeout-progress.test](../../../src/db/closeout-progress.test.ts), [live-closeout-ui.test](../../../test/live-closeout-ui.test.ts)                                                                                                                                                                                                                          |
| F76 | Offer a safe VM replacement and preserve the candidate during Closeout.                                                                      | [closeout-runner-wait.test](../../../test/closeout-runner-wait.test.ts), [vm-retry.test](../../../test/vm-retry.test.ts)                                                                                                                                                                                                                                                                                                                         |
| F77 | Bound stalled Closeout work while leaving healthy long commands alone.                                                                       | [closeout-quiet.test](../../../src/loop/closeout-quiet.test.ts)                                                                                                                                                                                                                                                                                                                                                                                  |
| F78 | Show undelivered questions and retry only while open.                                                                                        | [session-mirror.test](../../../test/session-mirror.test.ts), [session-page-questions.test](../../../test/session-page-questions.test.ts)                                                                                                                                                                                                                                                                                                         |
| F79 | Acknowledge replies that cannot be applied and preserve the original decision.                                                               | [session-mirror.test](../../../test/session-mirror.test.ts), [question-answer-route.test](../../../test/question-answer-route.test.ts)                                                                                                                                                                                                                                                                                                           |
| F81 | Bound repository reads and scheduler work while protecting healthy progress.                                                                 | [repository-read-limit.test](../../../test/repository-read-limit.test.ts), [scheduler-single-flight.test](../../../test/scheduler-single-flight.test.ts), [loop.test](../../../src/db/loop.test.ts)                                                                                                                                                                                                                                              |
| F82 | Run admission, lease expiry and unplaced run recovery independently. Release failed reservations.                                            | [scheduler-tick-split.test](../../../test/scheduler-tick-split.test.ts), [scheduler-orphan-tick.test](../../../test/scheduler-orphan-tick.test.ts), [queued-run-recovery.test](../../../test/queued-run-recovery.test.ts)                                                                                                                                                                                                                        |
| F83 | Explain owner limits consistently and hide revoked runners from setup prompts.                                                               | [queue-wait.test](../../../test/queue-wait.test.ts), [item-phase.test](../../../test/item-phase.test.ts)                                                                                                                                                                                                                                                                                                                                         |
| F84 | Report each unfinished item and its driver to workspace admins. Show work without a driver first as leases expire.                           | [drivers.test](../../../src/liveness/drivers.test.ts), [stuck-work-http.test](../../../test/stuck-work-http.test.ts)                                                                                                                                                                                                                                                                                                                             |
| F85 | Keep each wait’s original deadline. Race two sweeps and continue missing work once after the grace period.                                   | [wait-record.test](../../../src/db/wait-record.test.ts), [sweep.test](../../../src/liveness/sweep.test.ts), [drive-item.test](../../../src/db/drive-item.test.ts)                                                                                                                                                                                                                                                                                |
| F86 | Distinguish project and owner limits. Keep the same deadline through changes to setup, VM, model and runner waits.                           | [scheduler-fairness.test](../../../test/scheduler-fairness.test.ts), [queue-wait.test](../../../test/queue-wait.test.ts), [scheduler-parked-overflow.test](../../../test/scheduler-parked-overflow.test.ts), [scheduler-tick-split.test](../../../test/scheduler-tick-split.test.ts)                                                                                                                                                             |
| F87 | Remind once after a day about a pending start request or head approval. Leave the decision open.                                             | [mcp-work-writer.test](../../../test/mcp-work-writer.test.ts), [risk-approval.test](../../../src/loop/risk-approval.test.ts)                                                                                                                                                                                                                                                                                                                     |
| F88 | Retain Closeout deadlines across restart. Pause the quiet clock during a wait and pick up checks beside a visual review.                     | [verification.test](../../../src/liveness/verification.test.ts), [closeout-runner-wait.test](../../../test/closeout-runner-wait.test.ts), [check-hold.test](../../../test/check-hold.test.ts)                                                                                                                                                                                                                                                    |
| F89 | Track CI time across head changes and rechecks. Keep a separate deadline for each head in GitHub’s merge queue.                              | [wait-clock.test](../../../src/merge/wait-clock.test.ts)                                                                                                                                                                                                                                                                                                                                                                                         |
| F90 | Recover lost work once across clock jumps. Honor publication, quota and push waits. Ask after a second lost run.                             | [runless-recovery.test](../../../src/db/runless-recovery.test.ts), [clock-gap-parked-waits.test](../../../test/clock-gap-parked-waits.test.ts), [scheduler-orphan-tick.test](../../../test/scheduler-orphan-tick.test.ts), [publication-recovery-sweeps.test](../../../test/publication-recovery-sweeps.test.ts), [usage-pause-pglite.test](../../../test/usage-pause-pglite.test.ts), [push-outage.test](../../../src/loop/push-outage.test.ts) |
| F64 | Bound memory retries, wait for runner capacity and preserve a VM with an unsettled command.                                                  | [loop.out-of-memory.test](../../../test/loop.out-of-memory.test.ts), [transient-faults.recovery.test](../../../test/transient-faults.recovery.test.ts), [vm-retry.test](../../../test/vm-retry.test.ts), [runner-placement.test](../../../test/runner-placement.test.ts)                                                                                                                                                                         |

## Workflow matrix

Choose a [workflow](matrix.md) by stable ID. Keep IDs when revising rows. Append a new ID for new behavior. Link each runnable proof under `test/proofs` to at least one row. The catalog tests check those links, all state and event pairs, dashboard labels and startup decisions.

```sh
bun --no-env-file test ./.agents/skills/verify-paws/report.test.ts test/workflow-matrix.test.ts src/dashboard/src/live/issues.test.ts
export PAWS_EVIDENCE_DIR=$(mktemp -d /tmp/paws-matrix.XXXXXXXX)
export PAWS_PROOF_CONCURRENCY=1
bun --no-env-file .agents/skills/verify-paws/matrix.ts F07 F09
bun --no-env-file .agents/skills/verify-paws/matrix.ts --all
```

Each invocation runs shared checks once and prints its fresh `matrix-*` evidence directory. Read `matrix-results.md` by family and `matrix-results.json` by check. Compare the run date and Git revision with the changes under review. A pass covers the linked assertions. Check the exercise and expected result for the exact variants to observe. Skipped means at least one focused case was skipped. Unlinked means a column has no linked check. Missing means an expected result is absent. For the concurrency cases in F48 and F55, set `PAWS_TEST_DATABASE_URL` to a disposable PostgreSQL server. Inspect `tests.xml` and the individual proof reports for details. Use the live trial below to gather separate evidence from real agents.

For F66, `--browser` builds the dashboard and drives Chromium with scripted Claude and Codex clients. Check `browser/diff.png`, `browser/accepted.png` and `browser/accepted.json` for the reviewed commit, accepted branch and reload. Use Playwright's Chromium or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to the local executable.

```sh
bun --no-env-file .agents/skills/verify-paws/matrix.ts F55 F56 F57 F58 F59 F63 F66 --browser
```

To check that same delivery inside a guest, include F57 and F66 and use `--guest`. On x86-64 Linux, check access to KVM and install QEMU, `genisoimage`, `timeout` and OVMF with `/usr/share/OVMF/OVMF_CODE_4M.fd`. Supply a checksum-verified blank Linux cloud image in raw format with cloud-init, Git and Python 3. The command runs the browser journey, boots a temporary disk snapshot without a network interface and transfers the accepted Git bundle on a seed disk. Compare the commit in `guest.json` with the browser receipt. “Checkout only” records the guest's checkout and arithmetic check. Verify provisioning, agent execution and cleanup separately for the full F57 journey.

```sh
PAWS_TEST_VM_IMAGE=/absolute/path/to/image.raw bun --no-env-file .agents/skills/verify-paws/matrix.ts F57 F66 --guest
```

For F57, use `--kvm` to let Paws place the work and enroll the guest before implementation. Use the same verified image with Ubuntu cloud-init, `runuser` and a virtio network interface. The host also needs `qemu-img`, `/usr/bin/nc`, `/usr/sbin/ip` and permission to create user, PID, mount and network namespaces with `unshare`. Run in a disposable checkout with space for a temporary disk overlay. The browser and Paws run in a private network namespace with loopback only. QEMU forwards only the test enrollment and runner TLS ports. The guest runs the checkout’s runner code with scripted clients.

```sh
PAWS_TEST_VM_IMAGE=/absolute/path/to/image.raw bun --no-env-file .agents/skills/verify-paws/matrix.ts F57 F66 --kvm
```

Open the **Workflow** link in `matrix-results.md`. Check the guest boot ID, host and runner IDs, work item, run and command generations in `browser/accepted.json`. Implementation starts at the original head. Checks and review must see the accepted commit. The proof advances the sweep clock past the idle retention period after sleep. Require runner revocation, a stopped QEMU process, disk removal and one closed host billing interval. Compare the two screenshots with the accepted branch and its fresh checkout.

### Local issue VM provider (F57)

Use a disposable KVM host to check the provider itself. In addition to the KVM prerequisites above, enable nested virtualization, allow 11 GiB RAM for QEMU and reserve 40 GiB of free space on the temporary filesystem. Use a checksum-verified sealed Paws Ubuntu issue VM image with systemd, cloud-init and the runner release of the Paws under test. Check that `/usr/bin/mcopy` and the pinned `cloud-hypervisor` and `firmware.fd` under `/var/lib/paws-issue-vm/host` are installed; `sudo /opt/paws-runner/bin/paws-runner runner vm-host update` puts them there on a machine with the runner package. Run one proof at a time from the checkout root.

```sh
TMPDIR=/var/tmp PAWS_TEST_VM_IMAGE=/absolute/path/to/image.raw bun --no-env-file .agents/skills/verify-paws/provider.ts
```

The guest uses 4 vCPUs and 8 GiB. The launcher copies this machine’s `/usr/bin/qemu-img` and its libraries into the host. It prints the evidence directory. Inspect `provider.json` for the host, issue VM and runner IDs. The host boots from an overlay and uses the checkout’s systemd units, a qcow2 disk per issue VM and Cloud Hypervisor, with the example rules of [Network for microVMs](../../../deploy/issue-vm/README.md#network-for-microvms). Paws is at `https://10.0.2.100:<port>`, so the guest needs no DNS name for it. Verify eligibility and a fresh heartbeat on the same guest runner after wake. Paws puts the issue VM to sleep only once its runner reports that no agent sign-in is left. Require two starts and two stops of the same unit, two closed billing intervals, disk removal and runner revocation after the retention sweep. On failure, use the last phase and any recorded failure to locate the failing step. Pair this receipt with the F57 browser proof for implementation, review and delivery evidence.

## Behavioral proofs

`bun run verify:pilot > pilot.json` compares built-in old, new and empty loopback fixtures without Paws. The JSON report includes passing and failing requests, timeouts and listener cleanup. A successful command writes the report even when a scenario fails. It accepts no arguments and never changes a Closeout decision.

`bun run verify:proof [--changed <base>] [--shard <index>/<count>] [name…]` runs scenarios from `test/proofs/`. Each exports `covers`, `summary` and `run(proof)`. The driver in `test/proofs/harness.ts` scripts the person’s actions and asserts on fake providers. Reports go to `PAWS_EVIDENCE_DIR` (default `./proof-evidence`).

Start with the proof scenarios covering the changed behavior:

```sh
PAWS_EVIDENCE_DIR=/absolute/fresh/evidence bun --no-env-file scripts/verify-proof.ts --changed origin/main
```

`--changed` selects scenarios by their `covers` globs. Read the selected scenarios and confirm they exercise the claim. No matching scenario is not a passing behavioral proof. Run named scenarios when the claim needs them, for example:

```sh
PAWS_EVIDENCE_DIR=/absolute/fresh/evidence bun --no-env-file scripts/verify-proof.ts happy-path question-answered cancel-closes-pr
```

Omit names and `--changed` to run every scenario. CI does that on every pull request and on `main`, split over the `proof scenarios` jobs with `--shard`; one failed scenario fails the required check. Run them as a normal user: runner agents refuse to start as root. Each runs in a fresh disposable environment with real storage and Git, fake providers and scripted agent subprocesses. Inspect every retained `proof-<name>.json` assertion and its `.md` companion, as well as the command exit code.
Run `bun run bench:closeout [--base <ref>] [--samples 5]` to measure dispatch to Closeout acceptance and merge and write both reports to `PAWS_EVIDENCE_DIR`.

For a change to web or worker roles, run ownership, shared storage or webhook intake, run the process-loss proof:

```sh
PAWS_EVIDENCE_DIR=/absolute/fresh/evidence TMPDIR=/tmp bun --no-env-file test test/process-loss.test.ts
```

Each Paws process it starts runs with `--no-env-file`, an empty home and only `PATH`, `TMPDIR`, `LANG` and `TZ` from your shell, against one PGlite server, a fake S3 bucket and a fake GitHub that every external request is routed to (`test/fixtures/external-fetch.ts`). Web acknowledges a Linear delegation and a GitHub check suite while no worker runs, so the CI history job is still `pending` when web is killed and its home deleted. A live placeholder instance holds the lease of the item's job until the worker that gets it is up, so no startup recovery resumes the item. Two workers and a replacement web then start; after the CI job finishes, the worker that holds the job is killed the same way and the survivor must claim the same job once its lease is over. It always uses its own PGlite server, even when `PAWS_TEST_DATABASE_URL` is set. It writes `process-loss.json` with the recovery attempts, resume jobs, inbox and delivery rows, the CI history job and its runs, GitHub call counts, file hashes and leftover homes. Failure signals: a `waitFor` timeout naming the takeover, the resume job or the CI history job (their last rows are printed), or an evidence difference such as `runOwner: "other"`, a resume before the kill, a second or unfinished resume, `duplicate: false` on the replayed delegation, a CI read counted twice or a 404 for the Linear artifact. It enrolls no runner and no Linear workspace, so it does not show an agent turn resuming.

For a focused regression, inspect the appropriate `test/local/` driver and its companion tests. Current examples include `execution-stop-states.ts` and `runner-public-activity.ts`. Derive arguments and expected observations from the selected driver's source instead of assuming every probe has the same interface.

## Standalone feature map

For a single owner using New work with `PAWS_SIGN_IN=local`, success means accepting the reviewed commit as a new branch. The `happy-path` scenario above exercises a Linear delegation and a GitHub merge. Use these six scenarios for standalone verification.

```sh
evidence=$(mktemp -d /tmp/paws-standalone.XXXXXXXX)
PAWS_EVIDENCE_DIR="$evidence" PAWS_PROOF_CONCURRENCY=1 bun --no-env-file scripts/verify-proof.ts \
  standalone-install standalone-local-folder standalone-accepted-change \
  standalone-stopped-run standalone-broken-settings standalone-empty-change
```

Each scenario in `test/proofs/` starts its own Paws and exercises a real runner with scripted ACP turns and simulated guests. Check that loopback and the temporary enrollment listener can bind, and that the runner can create its private account home under `/dev/shm`. The launchers own teardown. Use a fresh evidence directory for every retry because the launcher replaces reports of the same name.

| Owner action                                                        | Scenario                     | What to check                                                                                                                                                            |
| ------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open an empty Paws, add one agent and a machine                     | `standalone-install`         | The owner gets a local session without sign-in. The machine runs work and the agent credential stays out of stored files.                                                |
| Make a change in a folder                                           | `standalone-install`         | Work without a folder is refused. The page shows the change of the finished work, and its transcript opens before and after a restart.                                   |
| Register a folder, start a change and remove the folder             | `standalone-local-folder`    | Only committed files reach the runner. The starting commit's checks govern the result. Removing the folder preserves the item and prevents new work.                     |
| Retry a local code task that made no changes                        | `standalone-empty-change`    | A failed read and a deliberate no-op each ask the owner. Retry starts one more turn. Explicit completion offers no branch and leaves the folder unchanged.               |
| Review a diff, move the source branch, ask for more work and accept | `standalone-accepted-change` | Stale acceptance fails. The new branch points at the displayed commit exactly once. The open branch, index and local edits survive. Dependent work waits for acceptance. |
| Recover after an agent crash                                        | `standalone-stopped-run`     | A replacement guest receives both the commit and the uncommitted draft. The final check sees both halves.                                                                |
| Fix invalid repository settings                                     | `standalone-broken-settings` | The question names the broken file before any agent starts. Committing the repair settles the question and releases the work.                                            |

Require all six JSON and Markdown pairs, every assertion passing and no GitHub or Linear requests. Record the candidate and accepted branch SHAs from the acceptance proof. Report scripted coverage separately from independent model review and KVM execution.

## Live standalone trial

Run only when the owner authorizes live inference. Use a clean checkout, a disposable Linux account with Node on PATH, Bubblewrap (`bwrap`), a short-lived trial key and no personal data. The simulated VM runs real commands as the current user. Claude runs under Bubblewrap with a private filesystem and host networking. Codex uses its native read-only sandbox. Paws signs in synthetic accounts. A host relay holds the OpenRouter key and allows up to 45 inference requests to `recursive/flint-v1.1:free` through Claude Code and Codex in separate sessions. Check the free model and account privacy settings before running.

Use Playwright's Chromium or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to an installed Chromium executable. The trial installs Claude Code and Codex from npm into its temporary folder, at the versions in `packages/plugin-claude/src/agent.lock` and `packages/plugin-codex/src/agent.lock`. From the repository root, build the dashboard and enter the key at the hidden prompt.

```sh
bun run build:dashboard
python3 -c 'import getpass, sys; sys.stdout.write(getpass.getpass("OpenRouter trial key: "))' | bun --no-env-file .agents/skills/verify-paws/live.ts --live
```

For a complete F57 and F66 run with live clients, use the KVM prerequisites above and a Linux x64 Node binary compatible with the guest. Use Node 24 on the pinned Ubuntu cloud image. The launcher installs the locked clients into the temporary home before isolating networking. The guest checks Node and Bubblewrap before enrollment. Allow at least 5 GiB in the temporary directory for packaging and the throwaway overlay. Set `TMPDIR` to a disk-backed directory if needed. The guest runs both clients unprivileged inside the disposable VM. Claude and Codex use the bundled Bubblewrap executable. On Ubuntu the guest loads a temporary AppArmor profile allowing that executable to create user namespaces. Codex uses read-only review. Restricted QEMU networking forwards the two Paws connections and one guest loopback port to the host relay’s private Unix socket. Only a per-run relay token enters the VM.

```sh
python3 -c 'import getpass, sys; sys.stdout.write(getpass.getpass("OpenRouter trial key: "))' | PAWS_TEST_VM_IMAGE=/absolute/path/to/image.raw bun --no-env-file .agents/skills/verify-paws/live.ts --live --kvm
```

The driver uses Chromium to register a throwaway Git folder with a failing Python check, submit New work, display the completed diff and accept it as `addition`. The relay advertises Read, Edit, `list_checks` and `run_check` to the implementer for up to eight tool rounds. Codex can use tools for up to six review rounds. Later requests for each client are text only. Paws saves the edit at turn completion. Require Claude Code to implement, the arithmetic check to pass and the native Codex review to run at the accepted head. The accepted branch must pass the same test in a fresh checkout. The original branch, staged edits, working edits and untracked notes must survive.

Inspect the printed evidence directory after cleanup. Require exit zero, both Messages and Responses calls and zero additional spend in `usage.json`. Check `diff.png`, `accepted.png` and the matching reviewed and accepted SHAs in `accepted.json`. Require `review.sawFix` to show a Codex tool read the corrected source. Record the configured model alongside the adapter's reported identity. Claude Code can advertise a family alias for a routed model. Separate sessions on one model prove session independence only. For throttling or unavailable models, preserve the failure and retry with a fresh instance after rechecking provider availability.

### Boat issue VM with live clients (F57 and F66)

Ask the owner to approve one private Boat sandbox on personal included time, a temporary Cloudflare Quick Tunnel and free Flint calls. Confirm the current small sandbox rate and allow for two 900-second windows, one for creation and one for resume. At $0.018 per hour the compute estimate is $0.009. Use an empty personal wallet with network controls, 1,800 seconds of included time and two starts available. Install `cloudflared`, OpenSSL, GNU tar and `setpriv` from util-linux on the Linux host. Build the dashboard and use the browser prerequisites above.

```sh
python3 -c 'import getpass; print(getpass.getpass("OpenRouter trial key: ")); print(getpass.getpass("Boat trial key: "))' | PAWS_BOAT_CONFIRM=one-personal-issue-vm bun --no-env-file .agents/skills/verify-paws/live.ts --live --boat
```

Paws places the dashboard item on Boat. The verification bootstrap installs the pinned clients and starts the proof runner in the sandbox. The authenticated bridge forwards the two runner TLS connections and the per-run model relay. Both provider keys stay on the controller. Inspect `submitted.png` and the delivery evidence above. Match the sandbox and runner in `boat.json` to `accepted.json`. Require all three commands on one runner, closed billing intervals, runner revocation, deletion by Paws and independent cleanup verification. After an interruption, check `recovery.json` for verified cleanup. If cleanup is unconfirmed, compare the recorded ID, name and `paws-proof` label to the personal inventory before removing that exact sandbox and verifying its absence.

## Agent accounts and usage limits

Agent accounts are signed in on the control plane and bound to the owner's runners. A change to accounts, credentials, usage readings or placement must still pause work when an account's quota is spent and resume it after the reset. Prove that through the path production uses: `bindingReadinessSteps` in `src/runner-placement`, which placement calls for every candidate runner. A helper that production no longer calls proves nothing, even when its test passes. Check with `git grep` that the function a test exercises has a production caller.

Run these offline checks from the checkout root with a disposable home. The package tests build the agents, use synthetic keys and direct the protocol handshake to the scripted ACP agent.

```sh
bun --no-env-file test --timeout=30000 test/agent-provider.test.ts test/plugin-agent-packages.test.ts test/inference-providers.test.ts test/runner-account-isolation.test.ts test/runner-model-placement.test.ts test/provider-usage-cooldown-pglite.test.ts test/usage-pause-pglite.test.ts test/plugin-agent-usage-limits.test.ts src/runner-worker/review-env.test.ts test/runner-cli-cause.test.ts src/agent-auth src/acp/acp.test.ts
PAWS_EVIDENCE_DIR=$(mktemp -d) bun --no-env-file scripts/verify-proof.ts account-provider-usage runner-model-probes runner-model-choice
```

Check the following outcomes.

- Anthropic, OpenAI and OpenRouter each check a key at their own address. A replacement works after refusal. Only the selected account's key reaches its probes, and saved results contain no credentials.
- A runner with an unavailable model cannot take an implementation or review turn. After an agent update, placement waits for a fresh catalog.
- A refused Claude probe leaves Codex available. The model question offers an available choice before the first turn.
- A provider reading with a window at 100% makes a bound account's readiness `exhausted` until the reset plus slack. After that the account is ready again.
- An account with extra usage stays available while a window is spent.
- A stale provider reading preserves a cooldown recorded by the runner. A newer reading with quota remaining clears it.
- A run that fails on quota is classified as a usage limit, not as `api_error: temporary provider failure`. That includes Codex's ACP `Internal error`, whose message travels in `error.data`.

If a change removes or reroutes one of these signals, add a proof step for the new path. Confirm the step fails without the change, then keep it.

## Runner releases

Promote a runner release only after the compatibility check passes against the Paws revision that is deployed, or about to be deployed, on every instance its runners talk to:

```sh
bun --no-env-file scripts/runner-compat.ts --paws-ref <deployed-sha> --runner-ref v<release>
```

It pairs the runner with a Paws built at `--paws-ref`, sends every runner event type with every field the runner's schema allows, including Closeout test-selection progress, and fails on any field Paws rejects, naming the field and both revisions. The `runner release` workflow runs it against the `PAWS_DEPLOYED_REVISION` repository variable, so update that variable whenever a Paws deploy changes the revision. If it fails, deploy a Paws that accepts the fields first. Don't loosen `/v1/events` validation.

## Local integration audit

```sh
bun --no-env-file scripts/verify-local.ts audit
bun --no-env-file scripts/verify-local.ts workspace
```

Drive these serially. `audit` builds the dashboard and runs `test/local/instance.ts`, including orchestration and boundary probes. `workspace` runs `test/local/workspace-instance.ts` for workspace access, authentication, authorization, refresh and startup behavior over local HTTP with scripted providers.

The launcher prints its `paws-verify-*` evidence directory. Read `manifest.json`, `commands.json`, command logs and `observations.json`. Require every relevant observation to pass. It retains evidence and removes its temporary home and scratch directory after the run.

`bun --no-env-file scripts/verify-local.ts check` runs lint, formatting, type checks, the test suite, dashboard build and links before the integration audit. For the repository's complete static and test checks, run `bun --no-env-file run check`; read `package.json` for its current contents. These are separate entry points.

## Load tests

`bun run verify:capacity [--steps 10,50,100] [--viewers 1000] [--out <dir>] [--inject-duplicate]` is the mixed-workload capacity test. CI does not run it. It seeds 1,000 signed-in viewers across 50 teams, 1,000 historical sessions and 10,000 completed jobs, then starts two Paws worker processes with scripted agents and the fake Linear tracker. Each viewer polls the dashboard every 5 s. Each step delegates its active runs, restarts one worker and revokes one viewer, then writes `capacity.json` and `capacity.md` to `--out` (default `PAWS_EVIDENCE_DIR`, else `./capacity-report`) and exits 1 on dashboard p95 of 1 s or more, any timeout or error, a runnable job older than 30 s, or a duplicate claim. The default is the 10-run step. It uses a PGlite socket server unless `PAWS_TEST_DATABASE_URL` names a PostgreSQL server, which is the setting that gives meaningful numbers. `--inject-duplicate` sends a second start for a running item and must fail.

`bun run verify:github-deliveries [--steps 10,50,100] [--seconds 20] [--out <dir>]` measures signed GitHub webhook deliveries against a disposable store with seeded work items and jobs. Each step sends at the specified rate in deliveries per second. It writes `github-deliveries.json` and `github-deliveries.md` to `--out` (default `PAWS_EVIDENCE_DIR`, else `./capacity-report`) and exits 1 if any response is non-200, a request times out, a step reaches a p95 of 1 second, or a database wait prevents counting rows or closing the store. It uses a PGlite socket server by default or the throwaway PostgreSQL database named by `PAWS_TEST_DATABASE_URL`. CI and `bun run check` do not run the load script.

## Browser verification

Build the dashboard and run its maintained browser proof:

```sh
bun --no-env-file run build:dashboard
bun --no-env-file scripts/verify-dashboard-ui.ts /absolute/fresh/browser-evidence
```

Inspect the driver's retained results and desktop/mobile screenshots, not just its exit code. Use the relevant focused UI driver for behavior the main dashboard proof does not exercise. Read its fixture and network interception before driving it.

### Dashboard changes

Use [Dashboard design](../../../AGENTS.md#dashboard-design) as the target for the flow being changed. Pick the relevant checks below. Keep the preview picker and example identities out of production.

- **Layout.** Compare the same state with the matching mockup at 1440×900 and inspect it at 390 px in light and dark themes. Try a long title, wrapped cost rows, an empty result and an error. Check space around borders, readable status text, visible focus and keyboard access. Open and close details with the keyboard and confirm focus and scroll return.
- **Setup and navigation.** Check fresh and configured states for the affected modes. Local has a single owner. In GitHub and Linear, compare an admin and a member, including waiting to join. Try a direct link, search, a shortcut, mobile navigation and Back. Verify the member never loads the admin view or host details.
- **Inbox.** Check that only questions, work that needs a person, pull requests and finished work are listed, and that a new agent message changes nothing. Switch threads while a reply is loading. Check that messages stay with their issue. Open the bottom panel over the transcript and dismiss it without losing your place.
- **Issues.** Filter the board, open an issue and distinguish a wait for capacity from VM creation, boot and connection. Check that the original request folds once as work starts and stays open if reopened during live updates. Keep setup events and check logs out of chat. Expand the transcript in place. Return to the same filtered board or list.
- **Settings.** Switch who pays and check which sign-in actions each person sees. Save, reload and verify the correct scope. Check a missing provider, an unavailable repository policy and a pending restart. Keep workspace secrets out of personal responses.
- **Costs.** Use two owners on one project, a reassigned issue, subscription coverage and unused runner time. Change only the other owner’s usage. Compare the member’s API response, chart, CSV and issue details before and after, including grouping by project. They must stay unchanged. Match the member’s paid total to their admin row for the same dates, and check personal VM spend over the same UTC month.

Update each changed page’s fixture in `test/dashboard-screens/` using invented names only. Screenshots are public. After the build, `bun --no-env-file scripts/dashboard-screenshots.ts <dir> [--base <build>] [screen…]` captures light and dark fixtures at 1440×900 and 1024×900. Use `--base` for a build comparison. The dashboard screenshots workflow comments on changed pages and publishes Dashboard screenshots and Visual Diff as pull request artifacts.

### Interactive inspection

Start one owned disposable fixture.

```sh
bun --no-env-file scripts/verify-local.ts serve
```

For workspace sign-in and settings, use `workspace-serve`, adding `--settings` for the settings fixture. Read the printed origin and evidence files and the selected fixture's source for scripted identities and login handling. Keep hosted navigation blocked. Inspect keyboard use, errors, loading and failure recovery, and desktop/mobile layouts for the changed flow.

Track the launched process and its printed port. These interactive fixtures expire after five minutes or accept SIGINT/SIGTERM. After the final drive, stop only processes this verification started and confirm their ports close. Clean failed-iteration residue without deleting evidence. Never stop another Paws instance.

## Report

Record the tested source SHA and diff, exact commands, exits, evidence locations and observed outcomes in scratch notes. State which claim passed, failed or could not be exercised. A green unit suite alone does not establish the behavioral claim. If a drive reveals a product failure, retain its evidence and report the failure rather than changing the expected result. Keep deferred work in tracker issues.
