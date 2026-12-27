import { expect, test } from "bun:test";
import plugin from "./index";
import type { ToolRequest, ToolResult, VerifyContext, VerifyInput } from "../../../src/plugins/sdk";

const empty = JSON.stringify([]);
const secretRows = JSON.stringify([
  {
    File: "src/config.ts",
    RuleID: "generic-api-key",
    StartLine: 4,
    Commit: "beef",
    Secret: "synthetic-secret-marker",
  },
]);
const result = (stdout: string, exitCode = 0): ToolResult => ({
  stdout,
  exitCode,
  stderr: "",
  files: [],
});

function run(config: VerifyInput["config"], respond: (request: ToolRequest) => ToolResult) {
  const requests: ToolRequest[] = [];
  const stored: Blob[] = [];
  const context = {
    runTool: async (request: ToolRequest) => {
      requests.push(request);
      return respond(request);
    },
    reportProgress: async () => {},
    storeEvidence: async ({ source }: Parameters<VerifyContext["storeEvidence"]>[0]) => {
      stored.push(source);
      return { id: "fixture", sha256: "fixture" };
    },
  };
  const input = {
    base: "a".repeat(40),
    head: "b".repeat(40),
    config,
  } as VerifyInput;
  return { verdict: plugin().run(input, context), requests, stored };
}
test("new secret sends back; existing secret does not; OSV is opt-in", async () => {
  const changed = run({}, ({ on }) =>
    result(on === "head" ? secretRows : empty, on === "head" ? 1 : 0),
  );
  expect((await changed.verdict).kind).toBe("send_back");
  expect(await changed.stored[0]!.text()).not.toContain("synthetic-secret-marker");
  expect(changed.requests.map(({ tool, on }) => [tool, on])).toEqual([
    ["gitleaks", "base"],
    ["gitleaks", "head"],
  ]);
  const existing = run({}, () => result(secretRows, 1));
  expect((await existing.verdict).kind).toBe("pass");
});
test("unavailable tools, disabled network and malformed reports block without leaking input", async () => {
  const failed = run({ osv: true }, ({ tool }) =>
    tool === "gitleaks" ? result(empty) : result("", 127),
  );
  expect((await failed.verdict).kind).toBe("blocked");
  const noPackages = run({ osv: true }, ({ tool }) =>
    tool === "gitleaks" ? result(empty) : result("", 128),
  );
  expect((await noPackages.verdict).kind).toBe("pass");
  const malformed = run({}, () => result("synthetic-secret-marker"));
  expect(JSON.stringify(await malformed.verdict)).not.toContain("synthetic-secret-marker");
  expect((await malformed.verdict).kind).toBe("blocked");
});

test("scanner definitions pin safe arguments, archive and report fields", () => {
  const [secrets, dependencies] = plugin().definition.tools;
  expect(secrets.downloads.x64.archiveMember).toBe("gitleaks");
  expect(secrets.discardStderr).toBe(true);
  expect(secrets.refuseCandidateFiles).toContain(".gitleaksignore");
  const template = secrets.trustedFiles.find(({ path }) => path === "report.tmpl")!.content;
  for (const raw of ["Secret", "Match", "Message", "Author", "Email", "Line }}"]) {
    expect(template).not.toContain(`$f.${raw}`);
  }
  expect(dependencies.discardStderr).toBe(true);
});
