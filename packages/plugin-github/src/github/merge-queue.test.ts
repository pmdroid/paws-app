import { describe, expect, test } from "bun:test";
import { createFakeMergeQueue } from "./fake";
import { classifyRemoval, hasMergeQueue } from "./merge-queue";

describe("GitHub merge queue", () => {
  test("detects whether the base branch has a merge queue", async () => {
    const queue = createFakeMergeQueue({ branches: ["main"] });
    const client = {
      request: async (request: Parameters<typeof queue.respond>[0]) =>
        (await queue.respond(request)) ?? { status: 404, body: {} },
    };
    const read = (branch: string) =>
      hasMergeQueue({ client, token: "t", owner: "acme", repo: "platform", branch });
    expect(await read("main")).toBe(true);
    expect(await read("release")).toBe(false);
  });

  test("only GitHub's answer that the app may not look counts as no queue", async () => {
    const read = (errors: object[]) =>
      hasMergeQueue({
        client: { request: async () => ({ status: 200, body: { data: null, errors } }) },
        token: "t",
        owner: "acme",
        repo: "platform",
        branch: "main",
      });
    const message = "Resource not accessible by integration";
    expect(await read([{ type: "FORBIDDEN", message }])).toBe(false);
    expect(await read([{ message: "Something went wrong" }])).toBeNull();
    expect(await read([{ type: "FORBIDDEN", message }, { message: "Timeout" }])).toBeNull();
  });

  test("classifies removal reasons", () => {
    expect(classifyRemoval("Merge conflict with main", null).cause).toBe("conflict");
    expect(classifyRemoval("MERGE_CONFLICT", null).cause).toBe("conflict");
    expect(classifyRemoval("Required status check failed", null).cause).toBe("failed");
    expect(classifyRemoval("CI_TIMEOUT", null).cause).toBe("failed");
    expect(classifyRemoval("MANUAL", { login: "octocat" }).cause).toBe("person");
    expect(classifyRemoval("", { login: "octocat" })).toEqual({
      cause: "person",
      reason: "",
      actor: "octocat",
    });
  });
});
