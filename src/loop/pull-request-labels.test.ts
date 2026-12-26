import { expect, test } from "bun:test";
import { draftLabelsLine } from "./pull-request-labels";

const change = { repository: "acme/widgets", number: 1 };

test("labels the host took say nothing, and every other answer is one line", async () => {
  const line = (setLabels?: Parameters<typeof draftLabelsLine>[0]["setLabels"]) =>
    draftLabelsLine(setLabels ? { setLabels } : {}, change, ["bug", "nope"]);
  expect(await line(async () => ({ state: "ready", value: null }))).toBeNull();
  expect(
    await line(async () => ({
      state: "refused",
      message: "acme/widgets has no label nope.",
    })),
  ).toBe("Skipped pull request labels: acme/widgets has no label nope.");
  expect(
    await line(async () => ({ state: "unavailable", message: "The host didn't answer." })),
  ).toBe("Couldn't add pull request labels: The host didn't answer.");
  expect(await line(() => Promise.reject(new Error("Stopped")))).toBe(
    "Couldn't add pull request labels: Stopped",
  );
  expect(await line()).toBe(
    "Skipped pull request labels bug, nope: not available on this code host.",
  );
});
