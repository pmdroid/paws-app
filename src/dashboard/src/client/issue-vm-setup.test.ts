import { expect, test } from "bun:test";
import { fullStatusFixture, issueResource } from "../../test/fixtures";
import { shown } from "../../test/place";
import { parseIssueDetailResponse } from "../contract";
import { issueVmPageView, issueVmSetupView } from "./issue-vm-setup";

const at = "2026-10-09T21:34:00.000Z";
const sent = {
  ...{
    attempt: 1,
    provider: "other-cloud",
    providerLabel: "Other Cloud",
    state: "creating",
    runner: null,
  },
  ...{ host: null, name: null, requestedAt: at, createdAt: null, packagesAt: null },
  ...{ runnerInstallAt: null, runnerOnlineAt: null, endedAt: null, failure: null },
};
const received = (issueVmAttempts: object[]) => {
  const parsed = parseIssueDetailResponse({
    ...issueResource(fullStatusFixture(), "ENG-104"),
    issueVmAttempts,
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed));
  return parsed.response.issueVmAttempts ?? [];
};
const input = (attempts: (typeof sent & { listed?: true })[], waitText?: string) => ({
  ...shown("slot"),
  attempts: received(attempts),
  issueVm: {
    ...{ provider: "other-cloud", state: "creating" as const, since: at, detail: null, line: "" },
    phase: waitText ? ("waiting" as const) : ("requested" as const),
    ...(waitText ? { waitText } : {}),
  },
  run: undefined,
  generatedAt: at,
});

test("the issue page says when .agents/paws.yaml chose the provider", () => {
  const listed = input([{ ...sent, listed: true }]);
  expect(issueVmPageView(listed)?.facts).toContainEqual([
    "Provider",
    "Other Cloud (from .agents/paws.yaml)",
  ]);
  expect(issueVmSetupView(listed)?.attempts[0]?.provider).toBe(
    "Other Cloud (from .agents/paws.yaml)",
  );

  const usual = input([sent]);
  expect(issueVmPageView(usual)?.facts).toContainEqual(["Provider", "Other Cloud"]);
});

test("the issue page shows why no listed provider can take the item", () => {
  const text = ".agents/paws.yaml allows only Other Cloud. Other Cloud isn't installed";
  expect(issueVmPageView(input([], text))?.message).toContain(text);
});
