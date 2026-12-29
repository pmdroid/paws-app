import { describe, expect, test } from "bun:test";
import { repositoryPrivate } from "../src/code-host";
import type { CommitSessionLine } from "../src/core";
import { createFakeCodeHost } from "../src/plugins";
import { parseRepositoryConfig } from "../src/repository-config";
import { commitSessionForItem } from "../src/workspace";

const ITEM = "01KDEXAMPLE0000000000000";
const ADDRESS = `https://paws.example.com/dashboard/issues/${ITEM}`;

function session(
  input: {
    private?: boolean | null;
    publicUrl?: string | null;
    setting?: CommitSessionLine;
    file?: () => Promise<ReturnType<typeof parseRepositoryConfig>>;
  } = {},
) {
  const text = `version: 1\n${input.setting ? `commits: { session_line: ${input.setting} }\n` : ""}`;
  return commitSessionForItem(ITEM, {
    publicUrl: input.publicUrl === undefined ? "https://paws.example.com/" : input.publicUrl,
    readConfig: input.file ?? (async () => parseRepositoryConfig(text)),
    isPrivate: async () => (input.private === undefined ? true : input.private),
  });
}

describe("the session line of a work item", () => {
  test("is the address in a private repository and only the id anywhere else", async () => {
    expect(await session()).toBe(ADDRESS);
    expect(await session({ private: false })).toBe(ITEM);
    expect(await session({ private: null })).toBe(ITEM);
    expect(await session({ publicUrl: null })).toBe(ITEM);
    expect(await session({ publicUrl: `https://${"a".repeat(600)}.example` })).toBe(ITEM);
  });

  test("follows commits.session_line of the repository", async () => {
    expect(await session({ setting: "off" })).toBeNull();
    expect(await session({ setting: "id" })).toBe(ITEM);
    expect(await session({ setting: "link", private: false })).toBe(ADDRESS);
    expect(await session({ setting: "link", publicUrl: null })).toBe(ITEM);
    expect(parseRepositoryConfig("version: 1\ncommits: { session_line: on }").error).toContain(
      "/commits/session_line",
    );
  });

  test("is only the id when the repository's file can't be read, and the default without a file", async () => {
    const vm = { packages: [] };
    expect(await session({ file: () => Promise.reject(new Error("offline")) })).toBe(ITEM);
    expect(await session({ file: async () => ({ vm, error: "unreadable" }) })).toBe(ITEM);
    expect(await session({ file: async () => ({ vm, missing: true, error: "missing" }) })).toBe(
      ADDRESS,
    );
  });
});

test("visibility is unknown without a host, a listing or an answer", async () => {
  const { plugin, connection, context, repository } = createFakeCodeHost();
  const host = plugin.host(context, connection);
  expect(await repositoryPrivate(plugin, context, repository)).toBe(true);
  const listing = (repositories: typeof host.repositories) => ({
    host: () => ({ ...host, repositories }),
  });
  const listed = (isPrivate: boolean) =>
    listing(async () => ({
      state: "ready",
      value: [{ id: "Acme/Widgets", defaultBranch: "main", private: isPrivate }],
    }));
  expect(await repositoryPrivate(listed(true), context, "acme/widgets")).toBe(true);
  expect(await repositoryPrivate(listed(false), context, "acme/widgets")).toBe(false);
  expect(await repositoryPrivate(listed(true), context, "acme/other")).toBeNull();
  expect(await repositoryPrivate(null, context, "acme/widgets")).toBeNull();
  const down = listing(async () => ({ state: "unavailable", message: "down" }));
  expect(await repositoryPrivate(down, context, "acme/widgets")).toBeNull();
  const two = {
    connections: { list: async () => [connection, { ...connection, id: "second" }] },
  } as unknown as typeof context;
  const secondOnly = {
    host: (_: unknown, { id }: { id: string }) => (id === "second" ? listed(true) : down).host(),
  };
  expect(await repositoryPrivate(secondOnly, two, "acme/widgets")).toBe(true);
  const refused = listing(async () => ({ state: "refused", message: "gone" }));
  expect(await repositoryPrivate(refused, context, "acme/widgets")).toBeNull();
});
