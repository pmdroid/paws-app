import { expect, test } from "bun:test";
import { ownAgent } from "../../test/plugin-sources";
import { agentSignIn } from "../plugins";

test("Claude and Codex check an explicitly selected OpenRouter key only with OpenRouter", async () => {
  for (const agent of ["claude", "codex"] as const) {
    const calls: string[] = [];
    let status = 200;
    const provider = ownAgent(agent, Date.now, undefined, async (url, init) => {
      calls.push(url);
      expect(init?.headers).toEqual({ Authorization: "Bearer test-key" });
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(null, { status });
    });
    expect(agentSignIn(provider, "api_key").id).toBe("api-key");
    const method = agentSignIn(provider, "api_key", "openrouter");
    if (method.kind !== "api-key") throw new Error("Expected an API key method");
    expect(method.vendor).toBe("OpenRouter");
    expect(await method.check("test-key")).toBe(true);
    for (status of [401, 403]) expect(await method.check("test-key")).toBe(false);
    status = 503;
    expect(await method.check("test-key").catch(String)).toBe(
      "Error: OpenRouter key check failed with status 503",
    );
    expect(calls).toEqual(Array(4).fill("https://openrouter.ai/api/v1/key"));
    expect(() => agentSignIn(provider, "subscription", "openrouter")).toThrow();
  }
});

test("each agent's API key is checked against its provider's endpoint", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  let status = 200;
  const request = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status });
  };
  const checkApiKey = (agent: string, key: string) => {
    const provider = ownAgent(agent, Date.now, undefined, request);
    const method = provider.signIns.find(({ kind }) => kind === "api-key");
    if (method?.kind !== "api-key") throw new Error("no API key sign-in");
    return method.check(key);
  };
  for (const agent of ["claude", "codex", "opencode"] as const)
    expect(await checkApiKey(agent, "key-1")).toBe(true);
  expect(calls.map(({ url, init }) => [url, init?.headers])).toEqual([
    [
      "https://api.anthropic.com/v1/models",
      { "x-api-key": "key-1", "anthropic-version": "2023-06-01" },
    ],
    ["https://api.openai.com/v1/models", { Authorization: "Bearer key-1" }],
    ["https://openrouter.ai/api/v1/key", { Authorization: "Bearer key-1" }],
  ]);
  expect(calls.every(({ init }) => init?.signal instanceof AbortSignal)).toBe(true);
  for (const rejected of [401, 403]) {
    status = rejected;
    expect(await checkApiKey("codex", "key-1")).toBe(false);
  }
  status = 500;
  const failed = await checkApiKey("codex", "key-1").catch((error: Error) => error);
  expect(String(failed)).toBe("Error: OpenAI key check failed with status 500");
  expect(String(failed)).not.toContain("key-1");
});
