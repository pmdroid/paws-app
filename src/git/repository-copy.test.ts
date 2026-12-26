import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { createGitRemote } from "../../test/git-remote";
import { isTransient } from "../core";
import { isAbsentFromRepository, readRepositoryCopy } from "./repository-copy";
import { copyChangedPaths, copyMergeBase } from "./repository-reader";

const remotes: { remove(): void }[] = [];
afterAll(() => {
  for (const created of remotes) created.remove();
});

function remote() {
  const created = createGitRemote({ "a.ts": "1\n", "src/deep/b.ts": "2\n" });
  remotes.push(created);
  created.run(["checkout", "-q", "-b", "work"]);
  const head = created.commit({ "src/deep/c.ts": "3\n" });
  const git = (...args: string[]) => created.run(args);
  return { git, main: created.start, head, access: created.access, source: created.source };
}

test("a copy reads commits, file names and files only when they are asked for", async () => {
  const { source, git, main, head } = remote();
  await readRepositoryCopy(source, undefined, async (copy) => {
    const objects = async () =>
      (await copy.git(["cat-file", "--batch-all-objects", "--batch-check=%(objecttype)"])).split(
        "\n",
      );
    expect(await copy.readMain()).toBe(main);
    expect(await objects()).toEqual(["commit", ""]);
    expect(await copyMergeBase(copy, main, head)).toBe(main);
    expect(await copyChangedPaths(copy, main, head)).toEqual(["src/deep/c.ts"]);
    expect(await objects()).not.toContain("blob");
    const [b, c] = ["src/deep/b.ts", "src/deep/c.ts"].map((name) =>
      git("rev-parse", `${head}:${name}`),
    );
    const read = await copy.readBlobs([b!, c!, b!]);
    expect(read.map((bytes) => Buffer.from(bytes).toString())).toEqual(["2\n", "3\n", "2\n"]);
    expect(await copy.git(["diff", "--numstat", main, head])).toBe("1\t0\tsrc/deep/c.ts\n");
  });
});

test("the copy stays for the next read, which still asks for access", async () => {
  const { source, access, main } = remote();
  const first = await readRepositoryCopy(source, undefined, async (copy) => copy.dir);
  const second = await readRepositoryCopy(source, undefined, async (copy) => {
    expect(await copy.readMain()).toBe(main);
    return copy.dir;
  });
  expect(second).toBe(first);
  expect(access.calls).toEqual(["read acme/widgets", "read acme/widgets"]);
  access.answers.read = { state: "refused", message: "No access any more" };
  const refused = readRepositoryCopy(source, undefined, async () => "read");
  await expect(refused).rejects.toThrow("No access any more");
});

test("a copy whose folder is gone is made again", async () => {
  const { source, main } = remote();
  const first = await readRepositoryCopy(source, undefined, async (copy) => copy.dir);
  rmSync(first, { recursive: true });
  await readRepositoryCopy(source, undefined, async (copy) => {
    expect(copy.dir).not.toBe(first);
    expect(existsSync(copy.dir)).toBe(true);
    expect(await copy.readMain()).toBe(main);
  });
});

test("reads at the same time share one copy and don't disturb each other", async () => {
  const { source, main, head } = remote();
  const read = () =>
    readRepositoryCopy(source, undefined, async (copy) => {
      await copy.readMain();
      return copyChangedPaths(copy, main, head);
    });
  expect(await Promise.all([read(), read(), read()])).toEqual([
    ["src/deep/c.ts"],
    ["src/deep/c.ts"],
    ["src/deep/c.ts"],
  ]);
});

test("an outage can be tried again, and a commit that isn't there can't", async () => {
  const { source, access } = remote();
  const absent = await readRepositoryCopy(source, undefined, (copy) =>
    copy.readCommits(["f".repeat(40)]),
  ).catch((error: unknown) => error);
  expect(isAbsentFromRepository(absent)).toBe(true);
  expect(isTransient(absent)).toBe(false);
  access.answers.read = { state: "unavailable", message: "Down", retryAt: Date.now() + 60_000 };
  const down = await readRepositoryCopy(source, undefined, async () => "read").catch(
    (error: unknown) => error,
  );
  expect(isTransient(down)).toBe(true);
  access.answers.read = {
    state: "ready",
    value: { url: "http://127.0.0.1:1/acme/widgets.git", signIn: null },
  };
  const unreachable = await readRepositoryCopy(source, undefined, (copy) => copy.readMain()).catch(
    (error: unknown) => error,
  );
  expect(isTransient(unreachable)).toBe(true);
});

test("the sign-in reaches Git and stays out of the copy and its errors", async () => {
  const seen: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const header = request.headers.get("authorization");
      seen.push(header);
      return header
        ? new Response("no", { status: 403 })
        : new Response("sign in", { status: 401, headers: { "www-authenticate": "Basic" } });
    },
  });
  try {
    const { source, access } = remote();
    access.answers.read = {
      state: "ready",
      value: {
        url: `http://127.0.0.1:${server.port}/acme/widgets.git`,
        signIn: { username: "paws", token: "secret-token", expiresAt: Date.now() + 60_000 },
      },
    };
    let dir = "";
    const refused = await readRepositoryCopy(source, undefined, (copy) => {
      dir = copy.dir;
      return copy.readMain();
    }).catch((error: unknown) => error);
    expect(seen).toContain(`Basic ${btoa("paws:secret-token")}`);
    expect(String(refused)).not.toContain("secret-token");
    expect(isTransient(refused)).toBe(false);
    expect(readFileSync(path.join(dir, "config"), "utf8")).not.toContain("secret-token");
  } finally {
    await server.stop(true);
  }
});
