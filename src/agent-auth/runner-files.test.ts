import { ownAgents } from "../../test/plugin-sources";
import { expect, test } from "bun:test";
import { accessCredentialExpiry, GOOGLE_AI_PLAN_CREDENTIAL_FILE } from "../runner-protocol";
import { runnerSignIn } from "./devices";

const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const decoded = (data: string) => JSON.parse(Buffer.from(data, "base64").toString());

const HOUR = 3_600_000;
test.each([
  [
    "claude",
    ".claude/.credentials.json",
    (expiresAt: number, renewal: string | null) => ({
      claudeAiOauth: { accessToken: "access", refreshToken: renewal, expiresAt },
    }),
    null,
  ],
  [
    "opencode",
    ".local/share/opencode/auth.json",
    (expires: number, refresh: string | null) => ({
      opencode: { type: "oauth", access: "access", refresh, expires },
      other: { type: "api", key: "fixture" },
    }),
    "",
  ],
] as const)(
  "the %s sign-in that Paws can't renew works on a runner until its access ends",
  (agent, path, stored, removed) => {
    const signIn = runnerSignIn(
      ownAgents(),
      agent,
      JSON.stringify([{ path, data: encoded(stored(HOUR, "renewal-secret")) }]),
    );
    expect(signIn).toMatchObject({ expiresAt: HOUR, renewable: false });
    expect(signIn.files.map((file) => decoded(file.data))).toEqual([stored(HOUR, removed)]);
  },
);

test("a setup token and an API key have no end that a runner has to watch", () => {
  for (const [path, value] of [
    [".claude/paws-oauth.json", { kind: "oauth_token", token: "fixture" }],
    [".paws/api-key.json", { kind: "api_key", agent: "claude", key: "fixture" }],
  ] as const) {
    const files = [{ path, data: encoded(value) }];
    expect(runnerSignIn(ownAgents(), "claude", JSON.stringify(files))).toEqual({
      files,
      expiresAt: null,
      renewable: false,
    });
  }
});

test("a central Google AI plan sign-in goes to the runner access-only with its expiry", () => {
  const stored = { type: "oauth", access: "a", refresh: "r", expires: 1_900_000_000_000 };
  const { files } = runnerSignIn(
    ownAgents(),
    "opencode",
    JSON.stringify([{ path: GOOGLE_AI_PLAN_CREDENTIAL_FILE, data: encoded(stored) }]),
    "google-ai-plan",
  );
  expect(decoded(files[0]!.data)).toEqual({ ...stored, refresh: "" });
  expect(accessCredentialExpiry(files)).toBe(1_900_000_000_000);
});
