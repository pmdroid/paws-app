import { cachedRepositoryPermission } from "../../../../src/core";
import { expect, test } from "bun:test";
import { readCollaboratorPermission } from "./collaborator-permission";
import type { GitHubClient } from "./types";

const tokenProvider = { mode: "app" as const, tokenFor: async () => "token" };

function client(answer: (path: string) => Promise<{ status: number; body: unknown }>) {
  const paths: string[] = [];
  const github: GitHubClient = {
    request: async ({ path }) => {
      paths.push(path);
      return answer(path);
    },
  };
  return {
    paths,
    read: (login: string) =>
      readCollaboratorPermission({
        client: github,
        owner: "acme",
        repo: "one",
        login,
        tokenProvider,
      }),
  };
}

test("push roles are write; role_name wins over the legacy permission; anything else is read", async () => {
  const roles: Record<string, unknown> = {
    admin: { permission: "admin", role_name: "admin" },
    maintainer: { permission: "write", role_name: "maintain" },
    writer: { permission: "write", role_name: "write" },
    custom: { permission: "write", role_name: "deployer" },
    triager: { permission: "write", role_name: "triage" },
    reader: { permission: "read", role_name: "read" },
  };
  const { paths, read } = client(async (path) => ({
    status: 200,
    body: roles[path.split("/")[5]!],
  }));
  const answers = await Promise.all(Object.keys(roles).map(read));
  expect(answers).toEqual(["write", "write", "write", "write", "read", "read"]);
  expect(paths[0]).toBe("/repos/acme/one/collaborators/admin/permission");
});

test("an outside account is read, and a failed or unanswered read is unknown", async () => {
  expect(await client(async () => ({ status: 404, body: {} })).read("visitor")).toBe("read");
  expect(await client(async () => ({ status: 502, body: {} })).read("pascal")).toBe("unknown");
  expect(await client(() => Promise.reject(new Error("aborted"))).read("pascal")).toBe("unknown");
});

test("one read per repository and login until ten minutes pass", async () => {
  let now = 0;
  const cached = cachedRepositoryPermission(() => now);
  const reads: string[] = [];
  const read = (login: string) => async () => (reads.push(login), "write" as const);
  await cached("acme/one", "Pascal", read("Pascal"));
  await cached("acme/one", "pascal", read("pascal"));
  await cached("acme/two", "pascal", read("two"));
  now = 10 * 60_000;
  await cached("acme/one", "pascal", read("again"));
  expect(reads).toEqual(["Pascal", "two", "again"]);
});
