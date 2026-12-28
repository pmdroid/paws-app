import {
  ownAgents,
  createCodexProvider,
  createOpencodeProvider,
  renewed,
} from "../../test/plugin-sources";
import { expect, test } from "bun:test";
import { type AgentDeviceSignIn } from "../plugins";
import { agentRegistry, runnerSignIn } from "./devices";
import { fakeCodexOAuth, fakeOpencodeConsole } from "./fake";

const file = (path: string, value: unknown) => ({
  path,
  data: Buffer.from(JSON.stringify(value)).toString("base64"),
});
const read = (data: string) => JSON.parse(Buffer.from(data, "base64").toString());

test("a stored Codex login rotates without sending the new refresh token to a runner", async () => {
  const fake = fakeCodexOAuth(Date.now);
  try {
    const method = agentRegistry([createCodexProvider(fake.issuer)]).device("codex");
    const old = file(".codex/auth.json", {
      auth_mode: "chatgpt",
      tokens: { access_token: "old", id_token: "old", refresh_token: "refresh-secret" },
    });
    const rotated = await renewed(method.refresh({ files: [old], expiresAt: 0 }));
    const signIn = runnerSignIn(ownAgents(), "codex", JSON.stringify(rotated.files));
    const [delivered] = signIn.files;
    expect(signIn).toMatchObject({ renewable: true, expiresAt: rotated.expiresAt });
    const stored = read(rotated.files[0]!.data);
    expect(stored.tokens.refresh_token).toBe("refresh-secret-1");
    expect(read(delivered!.data)).toEqual({
      ...stored,
      tokens: { ...stored.tokens, refresh_token: "" },
    });
  } finally {
    await fake.close();
  }
});

test("a stored OpenCode login rotates without sending the new refresh token to a runner", async () => {
  const fake = fakeOpencodeConsole("previous");
  try {
    const method = agentRegistry([createOpencodeProvider(fake.server)]).device("opencode");
    const old = file(".paws/opencode-credential.json", {
      type: "oauth",
      methodID: "device",
      access: "old",
      refresh: "previous",
      metadata: { server: fake.server, accountID: "old-id", email: "member@example.org" },
    });
    const rotated = await renewed(method.refresh({ files: [old], expiresAt: 0 }));
    const signIn = runnerSignIn(ownAgents(), "opencode", JSON.stringify(rotated.files));
    const [delivered] = signIn.files;
    expect(signIn).toMatchObject({ renewable: true, expiresAt: rotated.expiresAt });
    const stored = read(rotated.files[0]!.data);
    expect(stored.refresh).toBe("refresh-secret-1");
    expect(read(delivered!.data)).toEqual({ ...stored, refresh: "" });
  } finally {
    await fake.close();
  }
});

for (const [status, body, codex, opencode] of [
  [401, "", true, true],
  [400, { error: "invalid_grant" }, true, true],
  [400, { error: { code: "refresh_token_reused" } }, true, false],
  [400, { error: "invalid_request" }, false, false],
  [429, { error: "invalid_grant" }, false, false],
  [503, "<html>", false, false],
] as const)
  test(`renewals answered with ${status} ${JSON.stringify(body)} refuse the sign-in only when the provider says so`, async () => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(text, { status }),
    });
    const address = server.url.origin;
    const agents = agentRegistry([createCodexProvider(address), createOpencodeProvider(address)]);
    const tokens = { access_token: "a", id_token: "i", refresh_token: "r" };
    const metadata = { server: address, accountID: "id", email: "member@example.org" };
    const login = { type: "oauth", methodID: "device", access: "a", refresh: "r", metadata };
    try {
      for (const [agent, saved, refused] of [
        ["codex", file(".codex/auth.json", { auth_mode: "chatgpt", tokens }), codex],
        ["opencode", file(".paws/opencode-credential.json", login), opencode],
      ] as const) {
        const answer = agents.device(agent).refresh({ files: [saved], expiresAt: 0 });
        if (refused) expect(await answer).toEqual({ state: "refused" });
        else await expect(answer).rejects.toThrow();
      }
    } finally {
      await server.stop(true);
    }
  });

test("a new device grant can serve as the subscription default without a host branch", async () => {
  const base = createCodexProvider();
  const extra: AgentDeviceSignIn = {
    ...base.signIns[0],
    id: "example",
    async start() {
      return {
        deviceId: "private",
        userCode: "sample",
        verificationUri: "https://example.org",
        intervalSeconds: 2,
        expiresAt: 10000,
      };
    },
    async poll(prompt) {
      return prompt.deviceId === "private"
        ? { state: "signed-in", credential: { files: [], expiresAt: 20000 } }
        : { state: "denied" };
    },
  };
  const method = agentRegistry([
    {
      ...base,
      signIns: [...base.signIns, extra],
      defaultSignIn: { ...base.defaultSignIn, subscription: extra.id },
    },
  ]).device("codex");
  expect(await method.poll(await method.start())).toEqual({
    state: "signed-in",
    credential: { files: [], expiresAt: 20000 },
  });
});
