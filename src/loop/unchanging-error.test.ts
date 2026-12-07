import { expect, test } from "bun:test";
import { RunnerUnavailableError, UserFacingError, isTransient } from "../core";
import { unchangingErrorQuestion } from "./unchanging-error";

test.each([
  ["", false],
  [": offline-box: offline", false],
  [": first: agent not signed in; second: agent account sign-in needs repair", true],
])("a no-runner error with list %j retains its question and retry behavior", (list, asks) => {
  const message = `No paired runner can run claude for this issue right now${list}. Check runner availability and usage limits, then retry.`;
  const error = new UserFacingError(message, { cause: new RunnerUnavailableError(message) });
  expect(isTransient(error)).toBe(false);
  const question = unchangingErrorQuestion(error, "PAS-3450");
  if (asks) expect(question).toContain("no runner has a signed-in claude account");
  else expect(question).toBeNull();
});
