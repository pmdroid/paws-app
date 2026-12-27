import type { AccountRedaction } from "../acp";
import type { RunnerWorkerEvent } from "./index";

type Progress = Extract<RunnerWorkerEvent, { type: "closeout" }>["progress"];

// Invariant: Check identities, commit hashes and protocol fields must survive a short sign-in.
export function accountSafeProgress(p: Progress, keys: AccountRedaction): Progress {
  keys.refresh?.();
  if (!keys.active) return p;
  const text = (value: string) => keys.text(value);
  switch (p.type) {
    case "report":
      return {
        ...p,
        blocked: p.blocked && text(p.blocked),
        checks: p.checks.map((check) => ({ ...check, command: text(check.command) })),
      };
    case "started":
      return { ...p, command: text(p.command) };
    case "output":
      return { ...p, command: text(p.command), tail: text(p.tail) };
    case "finished":
      return {
        ...p,
        command: text(p.command),
        stdout: text(p.stdout),
        stderr: text(p.stderr),
        ...(p.failedTests
          ? {
              failedTests: {
                ...p.failedTests,
                shown: p.failedTests.shown.map((test) => ({
                  ...keys.record(test, true),
                  kind: test.kind,
                })),
              },
            }
          : {}),
        ...(p.testSelection
          ? { testSelection: { ...p.testSelection, reasons: p.testSelection.reasons.map(text) } }
          : {}),
      };
  }
}

export function accountSafeEvent(
  event: RunnerWorkerEvent,
  keys: AccountRedaction,
): RunnerWorkerEvent {
  keys.refresh?.();
  if (!keys.active) return event;
  const text = (value: string) => keys.text(value);
  // Security: Never change what a side-effecting request does by editing its arguments.
  function guard(...argumentsToCheck: unknown[]) {
    if (keys.contains(JSON.stringify(argumentsToCheck)))
      throw new Error("A runner request contains the account sign-in.");
    return event;
  }
  switch (event.type) {
    case "acp": {
      const clean = keys.record(event.event, true);
      clean.type = event.event.type;
      return { type: "acp", event: clean };
    }
    case "closeout":
      return { ...event, progress: accountSafeProgress(event.progress, keys) };
    case "progress":
    case "reply":
      return { ...event, text: text(event.text) };
    case "hook_failed":
      return { ...event, command: text(event.command), reason: text(event.reason) };
    case "agent_wait_started":
    case "agent_wait_ended":
      return {
        ...event,
        ...(event.title ? { title: text(event.title) } : {}),
        ...(event.kind ? { kind: text(event.kind) } : {}),
      };
    case "ci_rerun":
      return { ...event, reason: text(event.reason) };
    case "plan":
      return {
        ...event,
        steps: event.steps.map((step) => ({ ...step, content: text(step.content) })),
      };
    case "preview":
      if (event.url) guard(event.url);
      return { ...event, ...(event.message ? { message: text(event.message) } : {}) };
    case "preview_review":
      return guard(event.checks);
    case "tool":
      return guard(event.name, event.arguments);
    case "artifact":
      return guard(event.artifact.path, event.artifact.displayName, event.artifact.mimeType);
    case "repository":
      return guard(event.repository);
    case "question":
      return guard(event.question, event.context, event.options);
    case "pull_request":
      return guard(event.title, event.body, event.remaining, event.labels);
    case "recall":
      return guard("query" in event ? event.query : event.id);
    case "remember":
      return guard(
        ...event.operations.flatMap((operation) => [operation.content, operation.old_text]),
      );
    default:
      return event;
  }
}
