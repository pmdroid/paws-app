import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { parsePullRequest, startAskTeamBridge, type PullRequestDescription } from "../src/acp";
import { RunnerEventSchema } from "../src/runner-protocol";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const pr = (labels: unknown) => parsePullRequest({ title: "fix: a", body: "B", labels });

test("parsePullRequest keeps labels in order without duplicates", () => {
  expect(pr(["backport:skip", "ci", "backport:skip"]).labels).toEqual(["backport:skip", "ci"]);
  expect(pr(undefined)).toEqual({ title: "fix: a", body: "B" });
  expect(pr([]).labels).toBeUndefined();
});

test("parsePullRequest refuses more than 10 labels, an empty label or a multi-line label", () => {
  expect(pr(Array.from({ length: 10 }, (_, i) => `l${i}`)).labels).toHaveLength(10);
  expect(() => pr(Array.from({ length: 11 }, (_, i) => `l${i}`))).toThrow("at most 10 labels");
  expect(() => pr([""])).toThrow("one line of 1 to 50 characters");
  expect(() => pr(["a\nb"])).toThrow("one line of 1 to 50 characters");
  expect(() => pr(["x".repeat(51)])).toThrow("one line of 1 to 50 characters");
  expect(() => pr("backport:skip")).toThrow("at most 10 labels");
});

test("open_pull_request with labels emits a pull_request event carrying them", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-pr-labels-"));
  roots.push(root);
  const socketPath = join(root, "ask-team.sock");
  const emitted: unknown[] = [];
  const controller = new AbortController();
  const bridge = await startAskTeamBridge({
    socketPath,
    context: { itemId: "ENG-1", runId: "pr", role: "implementer", worktreePath: root },
    pullRequest: {
      async update(description: PullRequestDescription) {
        emitted.push(RunnerEventSchema.parse({ type: "pull_request", ...description }));
      },
    },
    signal: controller.signal,
  });
  try {
    await callTool(socketPath, "open_pull_request", {
      title: "fix: a",
      body: "B",
      labels: ["backport:skip", "backport:skip"],
    });
  } finally {
    await bridge.close();
  }
  expect(emitted).toEqual([
    { type: "pull_request", title: "fix: a", body: "B", labels: ["backport:skip"] },
  ]);
});

function callTool(socketPath: string, tool: string, args: Record<string, unknown>) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(socketPath, () =>
      socket.write(`${JSON.stringify({ id: 1, tool, arguments: args })}\n`),
    );
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (data += chunk));
    socket.on("error", reject);
    socket.on("end", () => resolve(data));
  });
}
