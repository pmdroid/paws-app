import { expect, test } from "bun:test";
import { decodePolicyChunk, decodePolicyFiles, type PolicyFilesLoad } from "../acp";
import { answerPolicyRequest } from "./closeout-policy";

const policy: PolicyFilesLoad = {
  ok: true,
  absent: false,
  digest: `sha256:${"a".repeat(64)}`,
  files: new Map([[".closeout/policy.toml", new TextEncoder().encode("version = 1\n")]]),
};

test("a Closeout policy request without an offset is refused as malformed", () => {
  const answer = answerPolicyRequest(policy, { type: "closeout_policy" });
  expect(decodePolicyChunk(answer)).toBeNull();
  expect(decodePolicyFiles(answer)).toEqual({
    ok: false,
    message: "Paws refused a malformed Closeout policy request",
  });
});

test.each([true, undefined] as const)("policy transfer with mode requested: %s", (flag) => {
  const configured = { ...policy, rulecheckMode: "enforce" } as const;
  const response = answerPolicyRequest(configured, {
    type: "closeout_policy",
    offset: 0,
    includeRulecheckMode: flag,
  });
  expect(decodePolicyFiles(decodePolicyChunk(response)!.data)).toEqual(flag ? configured : policy);
});
