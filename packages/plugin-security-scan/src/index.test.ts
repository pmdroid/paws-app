import { expect, test } from "bun:test";
import plugin from "./index";
import { tools } from "./tools";
import type { CheckInput, CheckParts, ToolRequest, ToolResult } from "../../../src/plugins/api";

const { check } = plugin();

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

function run(config: CheckInput["config"], respond: (request: ToolRequest) => ToolResult) {
  const requests: ToolRequest[] = [];
  const stored: Blob[] = [];
  const paws: Pick<CheckParts, "programs" | "evidence" | "progress"> & { signal: AbortSignal } = {
    signal: new AbortController().signal,
    programs: {
      async run(request) {
        requests.push(request);
        return respond(request);
      },
    },
    progress: { async report() {} },
    evidence: {
      async store(_name, source) {
        stored.push(source);
        return { id: "fixture", sha256: "fixture" };
      },
    },
  };
  const input: CheckInput = {
    itemId: "item",
    checkId: "security",
    attemptId: "attempt",
    round: 1,
    repository: "test/repo",
    base: "a".repeat(40),
    head: "b".repeat(40),
    config,
  };
  return { verdict: check.run(paws, input), requests, stored };
}
test("new secret sends back; existing secret does not; OSV is opt-in", async () => {
  const changed = run({}, ({ on, args }) =>
    result(
      on === "head" && args[0] === "dir" ? secretRows : empty,
      on === "head" && args[0] === "dir" ? 1 : 0,
    ),
  );
  expect((await changed.verdict).kind).toBe("send_back");
  expect(await changed.stored[0]!.text()).not.toContain("synthetic-secret-marker");
  expect(changed.requests.map(({ tool, on }) => [tool, on])).toEqual([
    ["gitleaks", "base"],
    ["gitleaks", "head"],
    ["gitleaks", "head"],
  ]);
  const existing = run({}, ({ args }) =>
    args[0] === "git" ? result(empty) : result(secretRows, 1),
  );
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
  const [secrets, dependencies] = tools;
  expect(secrets.downloads.x64.archiveMember).toBe("gitleaks");
  expect(secrets.discardStderr).toBe(true);
  expect(secrets.refuseCandidateFiles).toContain(".gitleaksignore");
  const template = secrets.trustedFiles.find(({ path }) => path === "report.tmpl")!.content;
  for (const raw of ["Secret", "Match", "Message", "Author", "Email", "Line }}"]) {
    expect(template).not.toContain(`$f.${raw}`);
  }
  expect(dependencies.discardStderr).toBe(true);
});

test("new high vulnerability blocks, low is recorded, known advisory stays baseline", async () => {
  const bom = (score: number, version: string, id: string) =>
    JSON.stringify({
      bomFormat: "CycloneDX",
      components: [
        {
          "bom-ref": "p",
          name: "sample",
          version,
          purl: `pkg:npm/sample@${version}`,
          evidence: { occurrences: [{ location: "bun.lock" }] },
        },
      ],
      vulnerabilities: [{ id, ratings: [{ score }], affects: [{ ref: "p" }] }],
    });
  const scan = (score: number, id: string) =>
    run({ osv: true }, ({ tool, on }) =>
      tool === "gitleaks"
        ? result(empty)
        : result(on === "base" ? bom(8.2, "1.0.0", "CVE-2026-1") : bom(score, "2.0.0", id), 1),
    );
  expect((await scan(8.2, "CVE-2026-2").verdict).kind).toBe("send_back");
  const low = scan(3.2, "CVE-2026-2");
  expect((await low.verdict).kind).toBe("pass");
  expect(await low.stored[0]!.text()).toContain("CVE-2026-2");
  const known = scan(9.8, "CVE-2026-1");
  expect((await known.verdict).kind).toBe("pass");
  expect(known.stored).toHaveLength(0);
});

test("a secret deleted before the final candidate is still found in signed base-to-head history", async () => {
  const scanned = run({}, ({ args }) =>
    args[0] === "git" ? result(secretRows, 1) : result(empty),
  );
  expect((await scanned.verdict).kind).toBe("send_back");
  expect(scanned.requests.find(({ args }) => args[0] === "git")?.args).toContain(
    "a".repeat(40) + ".." + "b".repeat(40),
  );
});
