import { expect, test } from "bun:test";
import { installationSettingsUrl, pushOutageQuestion } from "../src/loop/push-outage";

const outage = (installationId: string) => ({
  repository: "pmdroid/paws-demo",
  startedAt: 0,
  lastError: "denied",
  lastFailedAt: 0,
  failedProbes: 0,
  nextProbeAt: 0,
  probeJobId: null,
  installationUrl: installationSettingsUrl(installationId),
  questionId: null,
});

test("an unknown installation id names the settings in plain text instead of a broken link", () => {
  expect(installationSettingsUrl("")).toBeNull();
  const question = pushOutageQuestion(outage(""));
  expect(question).toContain("the Paws App's installation settings on GitHub");
  expect(question).not.toContain("https://github.com/settings/installations");
});

test("a known installation id links its settings", () => {
  expect(pushOutageQuestion(outage("42"))).toContain(
    "[the Paws App's installation settings](https://github.com/settings/installations/42)",
  );
});
