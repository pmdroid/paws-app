import { ownAgents } from "../../test/plugin-sources";
import { expect, test } from "bun:test";
import { accessCredentialExpiry, GOOGLE_AI_PLAN_CREDENTIAL_FILE } from "../runner-protocol";
import { runnerAccessFiles } from "./devices";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const decoded = (data: string) => JSON.parse(Buffer.from(data, "base64").toString());

test("a central Grok sign-in goes to the runner access-only", () => {
  const stored = {
    key: "grok-access",
    refresh_token: "grok-refresh",
    user_id: "u1",
    email: "a@example.com",
    create_time: "2026-11-18T01:10:00Z",
  };
  const [file] = runnerAccessFiles(
    ownAgents(),
    "grok",
    JSON.stringify([{ path: ".grok/auth.json", data: encoded(stored) }]),
  );
  expect(file?.path).toBe(".grok/auth.json");
  expect(decoded(file!.data)).toEqual({ ...stored, refresh_token: null });
});

test("a central Claude sign-in file is still refused", () => {
  expect(() =>
    runnerAccessFiles(
      ownAgents(),
      "claude",
      JSON.stringify([{ path: ".claude/.credentials.json", data: encoded({}) }]),
    ),
  ).toThrow("Unsupported central credential");
});

test("a central Google AI plan sign-in goes to the runner access-only with its expiry", () => {
  const stored = { type: "oauth", access: "a", refresh: "r", expires: 1_900_000_000_000 };
  const files = runnerAccessFiles(
    ownAgents(),
    "opencode",
    JSON.stringify([{ path: GOOGLE_AI_PLAN_CREDENTIAL_FILE, data: encoded(stored) }]),
    "google-ai-plan",
  );
  expect(decoded(files[0]!.data)).toEqual({ ...stored, refresh: "" });
  expect(accessCredentialExpiry(files)).toBe(1_900_000_000_000);
});
