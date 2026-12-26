import { expect, test } from "bun:test";
import {
  checkRepositoryReadAccess,
  checkRepositoryWriteAccess,
} from "../packages/plugin-github/src/github";

function check(response: Response | Error, app = false, read = false) {
  return (read ? checkRepositoryReadAccess : checkRepositoryWriteAccess)({
    owner: "acme",
    repo: "project",
    token: "host-only-token",
    app,
    signal: new AbortController().signal,
    fetch: async (url, init) => {
      expect(String(url)).toBe("https://api.github.com/repos/acme/project");
      expect(init?.redirect).toBe("error");
      if (response instanceof Error) throw response;
      return response;
    },
  });
}

test("repository probes distinguish definitive missing access from unknown API outcomes", async () => {
  expect(await check(new Response(null, { status: 404 }))).toBe(false);
  expect(await check(Response.json({ permissions: { push: false } }))).toBe(false);
  expect(await check(Response.json({ permissions: { push: true } }))).toBe(true);
  expect(await check(Response.json({}), true)).toBe(true);
  for (const status of [401, 403, 429, 500, 503])
    await expect(check(new Response(null, { status }))).rejects.toThrow("access check failed");
  await expect(check(new Error("Network unavailable"))).rejects.toThrow("Network unavailable");
  await expect(check(new DOMException("Timeout", "TimeoutError"))).rejects.toThrow("Timeout");
  await expect(check(new Response("invalid json"))).rejects.toThrow();
  await expect(check(Response.json({}))).rejects.toThrow("incomplete");
});

test("repository reads allow a token without push permission and fail on unknown outcomes", async () => {
  expect(await check(Response.json({ permissions: { push: false } }), false, true)).toBe(true);
  expect(await check(Response.json({}), false, true)).toBe(true);
  expect(await check(new Response(null, { status: 404 }), false, true)).toBe(false);
  await expect(check(new Response(null, { status: 403 }), false, true)).rejects.toThrow(
    "access check failed",
  );
});
