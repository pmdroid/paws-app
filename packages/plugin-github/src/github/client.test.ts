import { deadlineClock } from "../../../../test/deadline-clock";
import { githubRateLimitResetAt, GitHubHttpError } from "../host-fault";
import { expect, test } from "bun:test";
import { isTransient, transientRetryDelayMs } from "../../../../src/core";
import { createFetchGitHubClient } from "./client";

const request = { method: "GET" as const, path: "/test", token: "fake-token" };

test.each([
  [429, { message: "Too many requests" }],
  [500, { message: "Server error" }],
  [502, "Bad gateway"],
  [503, "Service unavailable"],
  [504, {}],
  [599, {}],
  [403, { message: "You have exceeded a secondary rate limit." }],
  [403, { message: "API rate limit exceeded" }],
  [403, "You have exceeded a secondary rate limit."],
  [200, { errors: [{ type: "RATELIMITED", message: "Please wait" }] }],
])("GitHub %d with %j throws a typed transient error", async (status, body) => {
  const client = createFetchGitHubClient(
    async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
        headers: { "retry-after": "45" },
      }),
  );
  const error = await client.request(request).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GitHubHttpError);
  expect(error).toMatchObject({ status, body, retryAfterMs: 45_000 });
  expect(isTransient(error)).toBe(true);
  expect(transientRetryDelayMs(1, error)).toBe(45_000);
});

test("a spent GitHub rate limit carries its reset time, and a GitHub 502 carries none", async () => {
  const reply = (status: number, headers: Record<string, string>) =>
    createFetchGitHubClient(
      async () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded for installation" }), {
          status,
          headers,
        }),
    )
      .request(request)
      .catch((failure: unknown) => failure);
  const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1800000000" };
  const limited = await reply(403, spent);
  expect(limited).toMatchObject({ status: 403, rateLimitResetAt: 1_800_000_000_000 });
  expect(githubRateLimitResetAt(limited, 0)).toBe(1_800_000_000_000);
  expect(githubRateLimitResetAt(new Error("merge failed", { cause: limited }), 0)).toBe(
    1_800_000_000_000,
  );
  expect(githubRateLimitResetAt(await reply(429, { "retry-after": "45" }), 1_000)).toBe(46_000);
  const both = await reply(403, { ...spent, "retry-after": "60" });
  expect(githubRateLimitResetAt(both, 1_799_999_990_000)).toBe(1_800_000_050_000);
  expect(githubRateLimitResetAt(both, 0)).toBe(1_800_000_000_000);
  const left = await reply(403, { ...spent, "x-ratelimit-remaining": "12" });
  expect(githubRateLimitResetAt(left, 0)).toBeNull();
  expect(githubRateLimitResetAt(await reply(502, spent), 0)).toBeNull();
  const forbidden = (headers: Record<string, string>) =>
    createFetchGitHubClient(
      async () => new Response(JSON.stringify({ message: "Forbidden" }), { status: 403, headers }),
    )
      .request(request)
      .catch((failure: unknown) => failure);
  expect(githubRateLimitResetAt(await forbidden(spent), 0)).toBe(1_800_000_000_000);
  expect(githubRateLimitResetAt(await forbidden({ "retry-after": "60" }), 0)).toBe(60_000);
  expect(await forbidden({})).toEqual({ status: 403, body: { message: "Forbidden" } });
});

test.each([400, 401, 403, 404, 409, 422])(
  "GitHub %d stays available to caller-specific handling",
  async (status) => {
    const body = { message: "Request refused" };
    const client = createFetchGitHubClient(
      async () => new Response(JSON.stringify(body), { status }),
    );
    expect(await client.request(request)).toEqual({ status, body });
  },
);

test.each([false, true])(
  "text downloads retain transient errors and retry-after, redirect: %s",
  async (redirect) => {
    const calls: { url: string; authorization: string | null }[] = [];
    const client = createFetchGitHubClient(async (url, init) => {
      calls.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (redirect && calls.length === 1)
        return new Response(null, {
          status: 302,
          headers: { location: "https://logs.example/test" },
        });
      return new Response("Service unavailable", { status: 503, headers: { "retry-after": "60" } });
    });
    const error = await client
      .request({ ...request, accept: "text" })
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(GitHubHttpError);
    expect(error).toMatchObject({ status: 503, retryAfterMs: 60_000 });
    expect(isTransient(error)).toBe(true);
    if (redirect)
      expect(calls[1]).toEqual({ url: "https://logs.example/test", authorization: null });
  },
);

test("successful log text mentioning rate limits stays readable", async () => {
  const body = "Test: handles a secondary rate limit. Passed.";
  const client = createFetchGitHubClient(async () => new Response(body));
  expect(await client.request({ ...request, accept: "text" })).toMatchObject({ status: 200, body });
});

test("a primary rate limit without retry-after waits until GitHub's reset time", async () => {
  const before = Date.now();
  const resetSeconds = Math.ceil(before / 1000) + 1800;
  const client = createFetchGitHubClient(
    async () =>
      new Response(JSON.stringify({ message: "API rate limit exceeded for installation" }), {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) },
      }),
  );
  const error = await client.request(request).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GitHubHttpError);
  expect(isTransient(error)).toBe(true);
  const waited = (error as GitHubHttpError).retryAfterMs ?? 0;
  expect(error).toMatchObject({ retryAtMs: resetSeconds * 1000 });
  expect(githubRateLimitResetAt(error, before + 1000)).toBe(resetSeconds * 1000);
  expect(waited).toBeGreaterThan(1_790_000);
  expect(waited).toBeLessThanOrEqual(resetSeconds * 1000 - before);
  expect(transientRetryDelayMs(1, error)).toBe(waited);
});

test("a reset header with requests left does not delay a retry", async () => {
  const client = createFetchGitHubClient(
    async () =>
      new Response("Service unavailable", {
        status: 503,
        headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "9999999999" },
      }),
  );
  const error = await client.request(request).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(GitHubHttpError);
  expect((error as GitHubHttpError).retryAfterMs).toBeUndefined();
});

test("an uploads request goes to uploads.github.com with the raw bytes", async () => {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const client = createFetchGitHubClient(async (url, init) => {
    sent.push({ url: String(url), init });
    return new Response("{}", { status: 201 });
  });
  const bytes = new Uint8Array([1, 2, 3]);
  await client.request({
    method: "POST",
    path: "/user-attachments/assets?name=a.png",
    token: "fake-token",
    body: bytes,
    uploads: true,
  });
  expect(sent[0]?.url).toBe("https://uploads.github.com/user-attachments/assets?name=a.png");
  expect(sent[0]?.init?.body).toBe(bytes);
  expect(sent[0]?.init?.redirect).toBe("manual");
  expect(sent[0]?.init?.headers).toMatchObject({
    Accept: "application/vnd.github+json",
    "Content-Type": "application/octet-stream",
  });
});

test.each(["diff", "zip"] as const)(
  "failed %s downloads discard error bytes and leave valid downloads intact",
  async (accept) => {
    const bytes = new TextEncoder().encode("fake-token ghp_otherToken");
    for (const status of [200, 503]) {
      const client = createFetchGitHubClient(async () => new Response(bytes, { status }));
      const result = await client.request({ ...request, accept }).catch((error: unknown) => error);
      if (status === 200) expect(result).toMatchObject({ body: bytes });
      else expect(result).toMatchObject({ status, body: null });
    }
  },
);

test.each([{ type: "RATE_LIMITED" }, { message: "API rate limit exceeded" }])(
  "GraphQL rate limits keep the later retry deadline, %j",
  async (detail) => {
    const reset = 2_000_000_000_000;
    const client = createFetchGitHubClient(async () =>
      Response.json(
        { errors: [detail] },
        {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset / 1000),
            "retry-after": "60",
          },
        },
      ),
    );
    const fault = await client
      .request({ ...request, path: "/graphql" })
      .catch((failure: unknown) => failure);
    expect(fault).toMatchObject({ status: 200, code: "rate_limited", rateLimitResetAt: reset });
    expect(githubRateLimitResetAt(fault, 0)).toBe(reset);
    expect(githubRateLimitResetAt(fault, reset - 1000)).toBe(reset + 59000);
  },
);

test.each([
  ["JSON", {}, 60_000],
  ["upload", { uploads: true }, 300_000],
  ["archive", { accept: "zip" }, 300_000],
  ["long operation", { timeoutMs: 120_000 }, 120_000],
] as const)(
  "limits %s requests without interrupting slow responses",
  async (_label, options, limit) => {
    const timer = deadlineClock(limit);
    const first = Promise.withResolvers<Response>();
    let received: AbortSignal | null | undefined;
    const client = createFetchGitHubClient(async (_, init) => {
      received = init?.signal;
      return first.promise;
    });
    const waiting = client.request({ ...request, ...options });
    expect(timer.pending()).toBe(1);
    timer.advance(limit - 1);
    expect(received?.aborted).toBe(false);
    first.resolve(new Response("{}", { status: 200 }));
    expect((await waiting).status).toBe(200);
    const hung = createFetchGitHubClient(
      async (_, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const second = hung.request({ ...request, ...options });
    timer.advance(limit);
    expect(isTransient(await second.catch((error) => error))).toBe(true);
  },
);

test("the caller can cancel a GitHub request before its deadline", async () => {
  const requestOwner = new AbortController();
  const client = createFetchGitHubClient(
    async (_, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );
  const pending = client.request({ ...request, signal: requestOwner.signal });
  requestOwner.abort(new Error("stopped"));
  await expect(pending).rejects.toThrow("stopped");
});
