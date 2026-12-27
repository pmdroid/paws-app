import { vmProviders } from "../src/config";
import { ok } from "node:assert/strict";
import { expect, test } from "bun:test";
import { createFakeGitReader } from "../src/closeout-spec";
import { createRepositoryVmReader } from "../src/repository-config";
import { waitFor } from "./wait-for";
import {
  DEFAULT_ISSUE_VM,
  issueVmSizes,
  limitTestGrowth,
  resolveIssueVm,
  requireIssueVmSize,
} from "../src/issue-vm/resources";

const need = { cpus: 4, memoryGb: 10 };
const empty = { packages: [] };
test("the same trusted commit supplies the VM and the maximum of Closeout checks", async () => {
  const git = createFakeGitReader();
  git.put(".agents/paws.yaml", "version: 1\n");
  git.put(
    ".agents/closeout.yaml",
    `specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: [bun, test]
    timeoutSeconds: 60
    resources: { cpus: 4, memory_gb: 2 }
  - id: suite
    kind: command
    gate: beforePR
    exec: [bun, test]
    timeoutSeconds: 60
    resources: { cpus: 2, memory_gb: 10 }
`,
  );
  const errors: unknown[] = [];
  const read = createRepositoryVmReader(git, (e) => errors.push(e));
  const file = await waitFor(() => read("mirror"));
  ok(file, "the trusted VM configuration must be available");
  expect(errors).toEqual([]);
  expect(read.testNeed("mirror")).toEqual(need);
  expect(git.calls.filter((c) => c === "fetch mirror")).toHaveLength(1);
  const spec = resolveIssueVm(file, need);
  expect(spec).toMatchObject({ vcpus: 6, memoryGb: 15 });
  expect(requireIssueVmSize(issueVmSizes(vmProviders()).boat!, spec)).toMatchObject({
    vcpus: 8,
    memoryGb: 16,
  });
});
test("pins and caps take precedence, and only growth for tests can be clipped", () => {
  expect(resolveIssueVm(empty)).toEqual(DEFAULT_ISSUE_VM);
  for (const key of ["max", "pinned"])
    expect(resolveIssueVm({ ...empty, [key]: { cpus: 3, memory_gb: 6 } }, need)).toMatchObject({
      vcpus: 3,
      memoryGb: 6,
    });
  const base = resolveIssueVm({ ...empty, resources: { cpus: 12, memory_gb: 24 } });
  expect(resolveIssueVm({ ...empty, resources: { cpus: 12, memory_gb: 24 } }, need)).toEqual(base);
  const sizes = [{ vcpus: 8, memoryGb: 16, diskGb: 80 }];
  const huge = resolveIssueVm(empty, { cpus: 64, memoryGb: 128 });
  expect(limitTestGrowth(DEFAULT_ISSUE_VM, huge, sizes)).toMatchObject({ vcpus: 8, memoryGb: 16 });
  expect(limitTestGrowth(base, huge, sizes)).toEqual(base);
});

test.each(["absent", "invalid"])(
  "an %s Closeout policy preserves repository sizing",
  async (state) => {
    const git = createFakeGitReader({
      ".agents/paws.yaml": "version: 1\nvm:\n  resources: { cpus: 8, memory_gb: 16 }\n",
    });
    if (state === "invalid") git.put(".agents/closeout.yaml", "items: [");
    const errors: unknown[] = [];
    const read = createRepositoryVmReader(git, (error) => errors.push(error));
    const file = await waitFor(() => read("mirror"));
    ok(file, "the trusted VM configuration must be available");
    expect(errors).toEqual([]);
    expect(read.testNeed("mirror")).toBeUndefined();
    expect(resolveIssueVm(file, read.testNeed("mirror"))).toMatchObject({ vcpus: 8, memoryGb: 16 });
  },
);
