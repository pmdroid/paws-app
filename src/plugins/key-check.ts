import type { AgentApiKeySignIn } from "./agent-api";

export function openRouterSignIn(
  request?: (url: string, init?: RequestInit) => Promise<Response>,
): AgentApiKeySignIn {
  return {
    ...defineApiKeySignIn(
      "OpenRouter",
      "https://openrouter.ai/api/v1/key",
      (key) => ({ Authorization: `Bearer ${key}` }),
      request,
    ),
    id: "openrouter",
  };
}

export function defineApiKeySignIn(
  vendor: string,
  url: string,
  headers: (key: string) => Record<string, string>,
  request: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): AgentApiKeySignIn {
  return {
    kind: "api-key",
    id: "api-key",
    billing: "api_key",
    vendor,
    async check(key) {
      const response = await request(url, {
        headers: headers(key),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return false;
      if (response.ok) return true;
      throw new Error(`${vendor} key check failed with status ${response.status}`);
    },
  };
}
