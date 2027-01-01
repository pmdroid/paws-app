import { expect, test } from "bun:test";
import { issueVmMarkerFile, onIssueVm } from "../src/runner-execution";

test("tests do the same on an issue VM as anywhere else", () => {
  expect(issueVmMarkerFile()).not.toBe("/etc/paws-runner/issue-vm");
  expect(onIssueVm()).toBe(false);
});
