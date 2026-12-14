import { journalCaught } from "../journal";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CommandWithheldError,
  writeProbeLog,
  type CommandRunResult,
  type LoggedCommandRequest,
  type ProbeRunRequest,
  type ProbeRunResult,
  type SessionCommandResult,
  type SessionRuleResult,
} from "../closeout-spec";

const REPORT_LIMIT = 65_536;

export function sessionCloseoutPath(root: string, taskId: string): string {
  const task = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  return join(root, "closeout", "evidence", task, "closeout-session.json");
}

export function readTaskSessionCloseout(
  root: string,
  taskId: string,
): { head: string; report: string; draft: string } | undefined {
  const current = sessionCloseoutPath(root, taskId);
  const legacy = join(root, "runs", taskId, "closeout-session.json");
  if (!existsSync(current) && existsSync(legacy)) return readSessionCloseout(legacy);
  return readSessionCloseout(current);
}

export function sessionCloseoutAccepted(report: string | undefined): boolean {
  if (report === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch (caughtError1) {
    journalCaught(caughtError1, "session-report.sessionCloseoutAccepted.parse", null);
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  const pending = record.pending;
  if (!Array.isArray(pending) || pending.some((id) => typeof id !== "string" || id.length === 0))
    return false;
  return pending.length === 0 && record.blocked === null;
}

export function writeSessionCloseout(
  path: string,
  head: string,
  report: string | undefined,
  draft = "",
): void {
  if (
    report === undefined ||
    Buffer.byteLength(report) > REPORT_LIMIT ||
    !/^[a-f0-9]{40}$/.test(head)
  ) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ head, report, ...(draft ? { draft } : {}) }), {
    mode: 0o600,
  });
}

export function readSessionCloseout(
  path: string,
): { head: string; report: string; draft: string } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (caughtError2) {
    journalCaught(caughtError2, "session-report.readSessionCloseout.parse", null);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.head !== "string" || !/^[a-f0-9]{40}$/.test(record.head)) return undefined;
  if (typeof record.report !== "string" || Buffer.byteLength(record.report) > REPORT_LIMIT)
    return undefined;
  return {
    head: record.head,
    report: record.report,
    draft: typeof record.draft === "string" ? record.draft : "",
  };
}

export class CloseoutResultMissingError extends Error {
  constructor(
    readonly checkId: string | undefined,
    readonly reason?: string,
  ) {
    super(
      `Closeout checks could not run on this commit: no result for ${checkId ?? "a command check"}${reason ? ` (${reason})` : ""}.`,
    );
    this.name = "CloseoutResultMissingError";
  }
}

export function missingResultReason(
  report: string | undefined,
  request: LoggedCommandRequest,
): string {
  if (report === undefined) return "the checks run returned no report";
  try {
    const parsed = JSON.parse(report) as {
      required?: {
        id?: string;
        status?: string;
        running?: boolean;
        result?: SessionCommandResult;
      }[];
      blocked?: unknown;
    };
    const entry = parsed.required?.find((candidate) => candidate.id === request.itemId);
    if (!entry)
      return typeof parsed.blocked === "string"
        ? `the policy was unavailable: ${parsed.blocked}`
        : "the checks run did not list it";
    if (entry.running) return "the checks run's turn ended before it reported";
    if (entry.status === "stale") return "its result is for an earlier version of the change";
    if (!entry.result) return "it never started";
    if (entry.result.head !== request.expectedHead) return "its result is for another commit";
    return "its result is for another command or timeout";
  } catch (caughtError) {
    journalCaught(caughtError, "session-report.missingResultReason.parse", request.itemId);
    return "the checks run's report is unreadable";
  }
}

function withheldBy(report: string | undefined, request: LoggedCommandRequest): string | undefined {
  try {
    const parsed = JSON.parse(report ?? "null") as {
      required?: {
        id?: string;
        kind?: string;
        status?: string;
        running?: boolean;
        result?: SessionCommandResult;
      }[];
    } | null;
    const entries = Array.isArray(parsed?.required) ? parsed.required : [];
    const entry = entries.find((candidate) => candidate.id === request.itemId);
    if (!entry || entry.result || entry.running || entry.status === "stale") return undefined;
    return entries.find(
      (candidate) =>
        candidate.kind === "command" &&
        candidate.result?.head === request.expectedHead &&
        (candidate.result.exitCode !== 0 || candidate.result.timedOut),
    )?.id;
  } catch (caughtError) {
    journalCaught(caughtError, "session-report.withheldBy.parse", request.itemId);
    return undefined;
  }
}

export function sessionCloseoutResult(
  report: string | undefined,
  request: LoggedCommandRequest,
): SessionCommandResult | undefined {
  try {
    const parsed = JSON.parse(report ?? "null");
    const entries = Array.isArray(parsed?.required) ? parsed.required : [];
    return entries.find(
      (entry: { id?: string; status?: string; result?: SessionCommandResult }) =>
        (!request.itemId || entry.id === request.itemId) &&
        entry.status !== "stale" &&
        entry.result?.head === request.expectedHead &&
        JSON.stringify(entry.result.argv) === JSON.stringify(request.argv) &&
        entry.result.timeoutSeconds === request.timeoutSeconds &&
        Number.isSafeInteger(entry.result.exitCode) &&
        Number.isFinite(entry.result.durationMs) &&
        entry.result.durationMs >= 0 &&
        typeof entry.result.stdout === "string" &&
        typeof entry.result.stderr === "string" &&
        typeof entry.result.timedOut === "boolean" &&
        typeof entry.result.truncated === "boolean",
    )?.result;
  } catch (caughtError3) {
    journalCaught(caughtError3, "session-report.sessionCloseoutResult.parse", request.itemId);
    return undefined;
  }
}

/**
 * The runner's result for a rule, when its probe hash is the policy's and its argv, head and
 * timeout are the ones this host would run. Anything else is no result.
 */
export function sessionProbeResult(
  report: string | undefined,
  request: Pick<ProbeRunRequest, "rule" | "argv" | "head" | "timeoutSeconds">,
): SessionRuleResult | undefined {
  try {
    const parsed = JSON.parse(report ?? "null");
    const entries = Array.isArray(parsed?.rules) ? parsed.rules : [];
    return entries.find(
      (entry: { id?: string; result?: SessionRuleResult }) =>
        entry.id === request.rule.id &&
        entry.result?.probeSha256 === request.rule.probeSha256 &&
        entry.result.head === request.head &&
        JSON.stringify(entry.result.argv) === JSON.stringify(request.argv) &&
        entry.result.timeoutSeconds === request.timeoutSeconds &&
        (entry.result.exitCode === null || Number.isSafeInteger(entry.result.exitCode)) &&
        Number.isFinite(entry.result.durationMs) &&
        entry.result.durationMs >= 0 &&
        typeof entry.result.stdout === "string" &&
        typeof entry.result.stderr === "string" &&
        typeof entry.result.timedOut === "boolean" &&
        typeof entry.result.dirty === "boolean" &&
        typeof entry.result.headMoved === "boolean" &&
        typeof entry.result.truncated === "boolean",
    )?.result;
  } catch (caughtError4) {
    journalCaught(caughtError4, "session-report.sessionProbeResult.parse", request.rule.id);
    return undefined;
  }
}

/** {@link sessionProbeResult} as a probe run on this host: the log is written, nothing is run. */
export function loggedSessionProbe(
  report: string | undefined,
  request: ProbeRunRequest,
): ProbeRunResult | undefined {
  const result = sessionProbeResult(report, request);
  if (!result) return undefined;
  if (result.stdout) request.onOutput?.("stdout", result.stdout, result.truncated);
  if (result.stderr) request.onOutput?.("stderr", result.stderr, result.truncated);
  return {
    argv: [...request.argv],
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    dirty: result.dirty,
    headMoved: result.headMoved,
    durationMs: result.durationMs,
    truncated: result.truncated,
    probeSha256: result.probeSha256,
    artifacts: [writeProbeLog(request, result.stdout, result.stderr)],
  };
}

export function loggedSessionCloseout(
  report: string | undefined,
  request: LoggedCommandRequest,
): CommandRunResult {
  const result = sessionCloseoutResult(report, request);
  if (!result) {
    const blocker = withheldBy(report, request);
    if (blocker !== undefined && request.itemId !== undefined)
      throw new CommandWithheldError(request.itemId, blocker);
    throw new CloseoutResultMissingError(request.itemId, missingResultReason(report, request));
  }
  const { stdout, stderr } = result;
  const bytes = Buffer.from(`STDOUT\n${stdout}\nSTDERR\n${stderr}`, "utf8");
  mkdirSync(dirname(request.logFile), { recursive: true, mode: 0o700 });
  writeFileSync(request.logFile, bytes, { mode: 0o600 });
  if (stdout) request.onOutput?.("stdout", stdout, result.truncated);
  if (stderr) request.onOutput?.("stderr", stderr, result.truncated);
  return {
    argv: [...request.argv],
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    dirty: false,
    headMoved: false,
    durationMs: result.durationMs,
    truncated: result.truncated,
    artifacts: [
      { path: request.artifactPath, sha256: createHash("sha256").update(bytes).digest("hex") },
    ],
    ...(Array.isArray(result.failedTests) ? { failedTests: result.failedTests } : {}),
    ...testSelectionOf(result.testSelection),
  };
}

function testSelectionOf(value: unknown): Pick<CommandRunResult, "testSelection"> {
  if (typeof value !== "object" || value === null) return {};
  const selection = value as Record<string, unknown>;
  const { mode, reasons, selected, base, head, selectedBy, exact, targets, files } = selection;
  if (
    (mode !== "full" && mode !== "selected") ||
    !Array.isArray(reasons) ||
    !reasons.every((reason) => typeof reason === "string") ||
    typeof selected !== "number" ||
    !Number.isSafeInteger(selected) ||
    typeof base !== "string"
  )
    return {};
  return {
    testSelection: {
      mode,
      reasons: reasons.slice(0, 10),
      selected,
      ...(typeof files === "number" && Number.isSafeInteger(files) && files >= 0 ? { files } : {}),
      ...(mode === "selected" &&
      Array.isArray(targets) &&
      targets.length === selected &&
      targets.every((file) => typeof file === "string" && file.length > 0)
        ? { targets }
        : {}),
      base,
      ...(typeof head === "string" ? { head } : {}),
      ...(selectedBy === "graph" || selectedBy === "direct" ? { selectedBy } : {}),
      ...(mode === "selected" && selectedBy === "graph" && exact === true ? { exact } : {}),
    },
  };
}
