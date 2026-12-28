# Paws core checks

Use the [workflow IDs](matrix.md) to check decisions Paws makes with local stores and fake dependencies. Run `bun --no-env-file .agents/skills/verify-paws/matrix.ts --core` for this table or append IDs such as `F57 F30` to narrow the run. Each row names the behavior covered by its focused tests. A shared file runs once.

For F07, F09 and F57, run the [local delivery and recovery journeys](SKILL.md#core-recovery) to check the handoff between the scheduler, the issue VM and the owner.

| ID | Paws decision | Focused tests |
| --- | --- | --- |
| F01 | Concurrent starts of one saved proposal create one session and one queued run. | [work-start.test](../../../test/work-start.test.ts) |
| F06 | Admit independent work, respect competing reservations and record startup timing. | [scheduler-admission.test](../../../test/scheduler-admission.test.ts), [metrics-startup.test](../../../test/metrics-startup.test.ts) |
| F07 | Release dependents only after a qualifying outcome, including an explicit no-change decision on the current run. | [states.test](../../../src/core/states.test.ts), [item-order-native.test](../../../test/item-order-native.test.ts) |
| F09 | Check owner acceptance, duplicate requests and recovery of a written branch. | [standalone-accepted-change.test](../../../test/standalone-accepted-change.test.ts), [local-delivery.test](../../../test/local-delivery.test.ts) |
| F14 | Authorize pause and resume against the current workspace and work item. | [execution-controls.test](../../../test/execution-controls.test.ts) |
| F15 | Fence stale restarts and roll back the handoff when admission fails. | [transactional-restart-pglite.test](../../../test/transactional-restart-pglite.test.ts) |
| F16 | Retain runner ownership until cancellation is reconciled, including after reopening the store. | [runner-cancel-pending.test](../../../test/runner-cancel-pending.test.ts) |
| F18 | Reject illegal transitions and prevent delayed failures from replacing a newer result. | [workflow-matrix.test](../../../test/workflow-matrix.test.ts), [transition.test](../../../test/transition.test.ts), [terminal-finalization.test](../../../test/terminal-finalization.test.ts) |
| F19 | Queue the next question until the open question is answered. | [question-lifecycle.test](../../../test/question-lifecycle.test.ts) |
| F21 | Refuse answers from another workspace or for an already answered question. | [question-answer-route.test](../../../test/question-answer-route.test.ts) |
| F22 | Record Stop from a pending question and release only confirmed no-change outcomes. | [lifecycle-history.test](../../../test/lifecycle-history.test.ts), [item-order-native.test](../../../test/item-order-native.test.ts) |
| F28 | Validate review independence against trusted policy and invalidate evidence after checkout exclusions change. | [gate.test](../../../src/closeout/gate.test.ts) |
| F29 | Distinguish interrupted and cancelled reviews and reject empty verdicts after a refused read. | [review-retry.test](../../../test/review-retry.test.ts) |
| F30 | Retry verification on the recorded head after a transient failure. Resume implementation only when the candidate is missing. | [defer.test](../../../src/db/defer.test.ts), [loop.closeout-stall.test](../../../test/loop.closeout-stall.test.ts) |
| F35 | Reconcile a lost merge reply and guard a second merge by head and base. | [host-merge.test](../../../test/merge/host-merge.test.ts) |
| F43 | Recover leases and queued work across downtime. | [runner-lease-downtime.test](../../../test/runner-lease-downtime.test.ts), [queued-run-recovery.test](../../../test/queued-run-recovery.test.ts) |
| F44 | Re-enter verification from eligible states and preserve the merge position on restart. | [transition.test](../../../test/transition.test.ts), [recovery.test](recovery.test.ts), [recovery.test](../../../src/core/recovery.test.ts) |
| F45 | Use checkpoint, ownership and retry history to choose the startup action. | [recovery.test](recovery.test.ts), [recovery.test](../../../src/core/recovery.test.ts), [transactional-restart-pglite.test](../../../test/transactional-restart-pglite.test.ts), [workflow-recovery-matrix.test](../../../test/workflow-recovery-matrix.test.ts) |
| F46 | Reject unavailable models and stale catalogs when choosing a runner. | [runner-model-placement.test](../../../test/runner-model-placement.test.ts) |
| F47 | Ignore stale VM generations and reconcile late create and wake results before reuse. | [issue-vm-lifecycle.test](../../../test/issue-vm-lifecycle.test.ts), [issue-vm-replace.test](../../../test/issue-vm-replace.test.ts), [issue-vm-delete.test](../../../test/issue-vm-delete.test.ts), [issue-vm-create-budget.test](../../../test/issue-vm-create-budget.test.ts) |
| F48 | Reconcile publication after an interrupted attempt. | [publication-recovery-sweeps.test](../../../test/publication-recovery-sweeps.test.ts) |
| F56 | Check local folder eligibility before handoff. | [standalone-local-folder-checks.test](../../../test/standalone-local-folder-checks.test.ts) |
| F57 | Check VM intent across work states, reopen all 15 progress phases and require readiness before dispatch. Exercise sleep, wake and deletion. | [issue-vm-enrollment.test](../../../test/issue-vm-enrollment.test.ts), [issue-vm-provider-progress.test](../../../test/issue-vm-provider-progress.test.ts), [recovery.test](recovery.test.ts), [issue-vm-start-wait.test](../../../test/issue-vm-start-wait.test.ts), [issue-vm-lifecycle.test](../../../test/issue-vm-lifecycle.test.ts) |
| F60 | Recover interrupted verification with the saved candidate after a clean shutdown or crash. | [interrupted-verification.test](../../../src/db/interrupted-verification.test.ts), [defer.test](../../../src/db/defer.test.ts) |
