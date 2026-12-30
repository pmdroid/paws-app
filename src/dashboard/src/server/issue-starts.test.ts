import { expect, test } from "bun:test";
import { ISSUE_STARTS_API_PATH } from "../issue-starts";
import { handleStatusRequest } from "./handler";
import type { IssueStartsOption } from "./issue-starts";

const base = "http://127.0.0.1:8787";
const tracker = {
  source: "example",
  label: "Example Tracker",
  hint: "An issue identifier or link",
  example: "ENG-123",
};

function request(
  body: unknown = { source: "example", target: "ENG-123" },
  extra: RequestInit = {},
) {
  return new Request(base + ISSUE_STARTS_API_PATH, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json", "x-paws-csrf": "csrf" },
    body: JSON.stringify(body),
    ...extra,
  });
}

function issueStarts(start: IssueStartsOption["start"]): IssueStartsOption {
  return { trackers: async () => [tracker], start };
}

test("a start passes the chosen tracker and the entered issue on and answers with its link", async () => {
  const calls: unknown[] = [];
  const started = { id: "session", url: "https://issues.example.test/1", label: "Example Tracker" };
  const response = await handleStatusRequest(request(), {
    csrfToken: "csrf",
    issueStarts: issueStarts(async (...args) => {
      calls.push(args);
      return started;
    }),
  });
  expect(response?.status).toBe(201);
  expect(await response?.json()).toEqual(started);
  expect(calls).toEqual([
    [{ source: "example", target: "ENG-123" }, `${base}/dashboard/`, expect.any(AbortSignal)],
  ]);
  expect(response?.headers.get("access-control-allow-origin")).toBeNull();
  expect(response?.headers.get("cache-control")).toBe("no-store");
});

test("remote, cross-origin, missing CSRF and malformed writes start nothing", async () => {
  let calls = 0;
  const options = {
    csrfToken: "csrf",
    issueStarts: issueStarts(async () => {
      calls++;
      return { id: "session", url: null, label: "Example Tracker" };
    }),
  };
  for (const write of [
    new Request(`https://remote.example${ISSUE_STARTS_API_PATH}`, { method: "POST" }),
    request({}, { headers: { origin: "https://attacker.example", "x-paws-csrf": "csrf" } }),
    request({}, { headers: { host: "attacker.example", "x-paws-csrf": "csrf" } }),
    request({}, { headers: { "sec-fetch-site": "cross-site", "x-paws-csrf": "csrf" } }),
    request({}, { headers: { "content-type": "application/json" } }),
  ])
    expect((await handleStatusRequest(write, options))?.status).toBe(403);
  for (const body of [
    null,
    { target: "ENG-1" },
    { source: "example", target: " " },
    { source: "example", target: "ENG-1", workspaceId: "other" },
    { source: "example", target: "x".repeat(5000) },
  ])
    expect((await handleStatusRequest(request(body), options))?.status).toBe(400);
  expect(calls).toBe(0);
  expect((await handleStatusRequest(request(), { csrfToken: "csrf" }))?.status).toBe(503);
});

test("the trackers that can start work are listed, none without a connected one", async () => {
  const list = async (option?: IssueStartsOption) => {
    const read = new Request(base + ISSUE_STARTS_API_PATH);
    const response = await handleStatusRequest(read, option ? { issueStarts: option } : {});
    return await response?.json();
  };
  expect(await list()).toEqual({ trackers: [] });
  expect(await list(issueStarts(async () => ({ refused: "" })))).toEqual({ trackers: [tracker] });
});

test("a refusal shows its reason, existing work its page, and a failure no secret", async () => {
  const post = async (start: IssueStartsOption["start"]) =>
    (await handleStatusRequest(request(), {
      csrfToken: "csrf",
      issueStarts: issueStarts(start),
    }))!;
  const refused = await post(async () => ({ refused: "Example Tracker is not connected." }));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "Example Tracker is not connected." });
  const existing = await post(async () => ({ existing: "/dashboard/issues/ENG-123" }));
  expect(existing.status).toBe(200);
  expect(await existing.json()).toEqual({ existing: "/dashboard/issues/ENG-123" });
  const failed = await post(async () => {
    throw new Error("secret-token");
  });
  expect(failed.status).toBe(502);
  expect(await failed.text()).not.toContain("secret-token");
});
