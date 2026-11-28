import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import {
  CloseoutResultMissingError,
  missingResultReason,
  loggedSessionCloseout,
  readSessionCloseout,
  sessionCloseoutAccepted,
  sessionCloseoutResult,
  writeSessionCloseout,
} from "./session-report";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const head = "a".repeat(40);

test("a clear closeout session report accepts command checks for that commit", () => {
  const clear = JSON.stringify({
    required: [
      {
        id: "test",
        status: "passed",
        result: {
          argv: ["bun", "test"],
          head,
          exitCode: 0,
          timedOut: false,
          durationMs: 2345,
          timeoutSeconds: 30,
          stdout: "real test output\n",
          stderr: "diagnostic\n",
          truncated: false,
        },
      },
    ],
    pending: [],
    blocked: null,
    bypassed: false,
  });
  expect(sessionCloseoutAccepted(clear)).toBe(true);
  expect(sessionCloseoutAccepted(JSON.stringify({ pending: ["test"], blocked: null }))).toBe(false);
  expect(
    sessionCloseoutAccepted(
      JSON.stringify({ pending: [], blocked: "changed paths are unavailable" }),
    ),
  ).toBe(false);
  expect(sessionCloseoutAccepted(undefined)).toBe(false);
  const root = mkdtempSync(join(tmpdir(), "paws-session-closeout-"));
  roots.push(root);
  const path = join(root, "closeout-session.json");
  writeSessionCloseout(path, head, clear);
  expect(readSessionCloseout(path)).toEqual({ head, report: clear, draft: "" });
  writeSessionCloseout(path, head, clear, "a".repeat(64));
  expect(readSessionCloseout(path)?.draft).toBe("a".repeat(64));
  const log = join(root, "command.log");
  const passed = loggedSessionCloseout(readSessionCloseout(path)?.report, {
    cwd: root,
    argv: ["bun", "test"],
    timeoutSeconds: 30,
    logFile: log,
    artifactPath: "command.log",
    expectedHead: head,
  });
  expect(passed.exitCode).toBe(0);
  expect(passed.durationMs).toBe(2345);
  expect(readFileSync(log, "utf8")).toContain("real test output");
  expect(readFileSync(log, "utf8")).toContain("diagnostic");
  expect(passed.dirty).toBe(false);
  expect(passed.headMoved).toBe(false);
  writeSessionCloseout(path, head, undefined);
  expect(readSessionCloseout(path)).toBeUndefined();
  const missing = join(root, "missing.log");
  expect(() =>
    loggedSessionCloseout(undefined, {
      cwd: root,
      argv: ["bun", "test"],
      timeoutSeconds: 30,
      logFile: missing,
      artifactPath: "missing.log",
      expectedHead: head,
    }),
  ).toThrow(CloseoutResultMissingError);
  expect(existsSync(missing)).toBe(false);
});

test("remote command results without a match for the head, command, timeout or check never become failures", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-session-reject-"));
  roots.push(root);
  for (const patch of [
    { head: "b".repeat(40) },
    { argv: ["true"] },
    { durationMs: -1 },
    { timeoutSeconds: 5 },
    { timeoutSeconds: undefined },
    { id: "lint" },
    { status: "stale" },
  ]) {
    const {
      id = "test",
      status = "passed",
      ...result
    } = patch as Record<string, unknown> & { head?: string; id?: string; status?: string };
    const report = JSON.stringify({
      required: [
        {
          id,
          status,
          result: {
            argv: ["bun", "test"],
            head,
            exitCode: 0,
            timedOut: false,
            durationMs: 20,
            timeoutSeconds: 30,
            stdout: "real",
            stderr: "",
            truncated: false,
            ...result,
          },
        },
      ],
    });
    const request = {
      cwd: root,
      argv: ["bun", "test"],
      itemId: "test",
      expectedHead: head,
      timeoutSeconds: 30,
      artifactPath: "log",
      logFile: join(root, "log"),
    };
    expect(sessionCloseoutResult(report, request)).toBeUndefined();
    expect(() => loggedSessionCloseout(report, request)).toThrow(
      `Closeout checks could not run on this commit: no result for test (${missingResultReason(report, request)}).`,
    );
    expect(missingResultReason(report, request)).toBe(
      patch.head
        ? "its result is for another commit"
        : patch.id
          ? "the checks run did not list it"
          : patch.status
            ? "its result is for an earlier version of the change"
            : "its result is for another command or timeout",
    );
  }
});

test("a missing result names why it is missing", () => {
  const request = {
    cwd: "/",
    argv: ["bun", "test"],
    itemId: "test",
    expectedHead: "a".repeat(40),
    timeoutSeconds: 30,
    artifactPath: "log",
    logFile: "/dev/null",
  };
  const reason = (report: unknown) => missingResultReason(JSON.stringify(report), request);
  expect(reason({ required: [{ id: "test", status: "missing", running: true }] })).toBe(
    "the checks run's turn ended before it reported",
  );
  expect(reason({ required: [{ id: "test", status: "missing" }] })).toBe("it never started");
  expect(reason({ required: [], blocked: "origin/main is unavailable" })).toBe(
    "the policy was unavailable: origin/main is unavailable",
  );
  expect(missingResultReason(undefined, request)).toBe("the checks run returned no report");
});

test("a remote command result carries a well-formed test selection and drops a malformed one", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-session-selection-"));
  roots.push(root);
  const testSelection = {
    mode: "graph",
    reasons: ["a.test.ts changed"],
    files: 1,
    base: head,
    head,
  };
  const logged = (selection: unknown, extra: object = {}) =>
    loggedSessionCloseout(
      JSON.stringify({
        required: [
          {
            id: "test",
            status: "failed",
            result: {
              argv: ["bun", "test"],
              head,
              exitCode: 1,
              timedOut: false,
              durationMs: 5,
              timeoutSeconds: 30,
              stdout: "",
              stderr: "",
              truncated: false,
              testSelection: selection,
              ...extra,
            },
          },
        ],
      }),
      {
        cwd: root,
        itemId: "test",
        argv: ["bun", "test"],
        timeoutSeconds: 30,
        logFile: join(root, "test.log"),
        artifactPath: "test.log",
        expectedHead: head,
      },
    );
  expect(logged(testSelection).testSelection).toEqual(testSelection as never);
  const scenarios = [{ name: "merge", ms: 1200, passed: true }];
  const bad = [...scenarios, { name: "ask", ms: -1, passed: true }];
  expect(logged(testSelection, { proofScenarios: bad }).proofScenarios).toEqual(scenarios);
  expect(logged(testSelection)).not.toHaveProperty("proofScenarios");
  const line = 'proof-scenario {"name":"ask","ms":30,"passed":false}';
  expect(logged(testSelection, { stdout: `${line}\n` }).proofScenarios).toEqual([
    { name: "ask", ms: 30, passed: false },
  ]);
  expect(logged({ ...testSelection, mode: "some" })).not.toHaveProperty("testSelection");
  const legacy = { mode: "selected", reasons: ["a"], selected: 2, base: head };
  expect(logged(legacy).testSelection).toEqual({
    mode: "graph",
    reasons: ["a"],
    files: 2,
    base: head,
    head: "",
  });
});
