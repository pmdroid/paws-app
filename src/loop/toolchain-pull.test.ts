import { afterEach, expect, test } from "bun:test";
import { createGitRemote } from "../../test/git-remote";
import { createFakeCodeHost, type CodeHost } from "../plugins";
import { formatToolchainQuestion, type ToolchainFile } from "../runner-protocol";
import { addToolchainEntries, toolchainPullContext } from "./toolchain-pull";

const repository = {
  owner: "acme",
  repo: "widgets",
  remoteUrl: "https://git.example/acme/widgets.git",
};
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((remove) => remove()));

function fakeRepository(files: Record<string, string> = {}) {
  const git = createGitRemote({ "README.md": "# Acme\n", ...files });
  cleanup.push(git.remove);
  const { plugin, context, connection, remote } = createFakeCodeHost();
  const fake = plugin.host(context, connection);
  const calls: string[] = [];
  // Why: The pushes land in the repository on disk, so the host reads its branches there.
  const called = (name: string) => {
    calls.push(name);
    const format = "--format=%(refname:short) %(objectname)";
    remote.branches.clear();
    for (const line of git.run(["for-each-ref", format, "refs/heads"]).split("\n"))
      remote.branches.set(line.split(" ")[0]!, line.split(" ")[1]!);
  };
  const host: CodeHost = {
    ...fake,
    gitAccess: (id, purpose, call) => {
      called(purpose);
      return git.access.gitAccess(id, purpose, call);
    },
    changes: {
      ...fake.changes,
      find: (id, branch) => (called("find"), fake.changes.find(id, branch)),
      open: (input) => (called("open"), fake.changes.open(input)),
    },
  };
  return {
    host,
    git,
    calls,
    changes: remote.changes,
    branchFile: (file: string) => git.run(["show", `paws/toolchain:${file}`]),
    mainTip: () => git.run(["rev-parse", "main"]),
    failAll: () => {
      host.changes.find = async () => ({ state: "unavailable", message: "The host is down." });
    },
  };
}

function question(entries: { name: string; version: string }[], file: ToolchainFile = "mise.toml") {
  return formatToolchainQuestion({
    descriptions: ["package.json needs node, which isn't installed on the runner."],
    file,
    entries,
  });
}

const item = (n: number) => ({ id: `item${n}`, key: `PAS-${n}` });

test("a toolchain question without mise.toml opens one pull request with exactly the entries", async () => {
  const fake = fakeRepository();
  const lines: string[] = [];
  const context = await toolchainPullContext({
    question: question([
      { name: "node", version: "22" },
      { name: "rust", version: "1.86" },
    ]),
    item: item(1),
    repository,
    host: fake.host,
    session: async () => "01KDEXAMPLE0000000000000",
    journal: (line) => lines.push(line),
  });
  expect(context).toBe(
    "Paws opened https://fake.example/acme/widgets/changes/1 with these entries. Merge it and this issue continues by itself.",
  );
  expect(fake.branchFile("mise.toml")).toBe('[tools]\nnode = "22"\nrust = "1.86"');
  expect(fake.changes).toHaveLength(1);
  expect(fake.changes[0]!.title).toBe("Declare the tools Paws runners need");
  expect(fake.changes[0]!.body).toContain("mise.toml");
  expect(fake.changes[0]!.body).toContain("PAS-1");
  expect(fake.mainTip()).toBe(fake.git.start);
  expect(fake.changes[0]!.state).toBe("open");
  expect(fake.git.run(["log", "-1", "--format=%an %s", "paws/toolchain"])).toBe(
    "Fake host Declare the tools Paws runners need in mise.toml",
  );
  expect(fake.git.run(["log", "-1", "--format=%b", "paws/toolchain"]).trim()).toBe(
    "Paws-Session: 01KDEXAMPLE0000000000000",
  );
  expect(fake.git.run(["diff", "--name-only", "main", "paws/toolchain"])).toBe("mise.toml");
  expect(lines).toEqual([]);
});

test("entries go under the existing [tools] table and a second item reuses the pull request", async () => {
  const fake = fakeRepository({
    "mise.toml": '[env]\nA = "1"\n\n[tools]\nbun = "1.4"\n\n[tasks.x]\nrun = "y"\n',
  });
  const first = await toolchainPullContext({
    question: question([{ name: "node", version: "22" }]),
    item: item(1),
    repository,
    host: fake.host,
    session: async () => null,
  });
  expect(fake.branchFile("mise.toml")).toBe(
    '[env]\nA = "1"\n\n[tools]\nbun = "1.4"\nnode = "22"\n\n[tasks.x]\nrun = "y"',
  );
  const second = await toolchainPullContext({
    question: question([
      { name: "node", version: "22" },
      { name: "go", version: "1.24" },
    ]),
    item: item(2),
    repository,
    host: fake.host,
    session: async () => null,
  });
  expect(second).toBe(first);
  expect(fake.changes).toHaveLength(1);
  expect(fake.branchFile("mise.toml")).toBe(
    '[env]\nA = "1"\n\n[tools]\nbun = "1.4"\nnode = "22"\ngo = "1.24"\n\n[tasks.x]\nrun = "y"',
  );
  expect(fake.mainTip()).toBe(fake.git.start);
});

test("a .tool-versions question replaces the tool's line or adds one", async () => {
  const fake = fakeRepository({ ".tool-versions": "node 18\nbun 1.4\n" });
  await toolchainPullContext({
    question: question(
      [
        { name: "node", version: "22" },
        { name: "go", version: "1.24" },
      ],
      ".tool-versions",
    ),
    item: item(1),
    repository,
    host: fake.host,
    session: async () => null,
  });
  expect(fake.branchFile(".tool-versions")).toBe("node 22\nbun 1.4\ngo 1.24");
});

test("a branch left over from a closed pull request starts again from main", async () => {
  const fake = fakeRepository();
  fake.git.run(["checkout", "-q", "-b", "paws/toolchain"]);
  fake.git.commit({ "old.txt": "old\n" });
  fake.git.run(["checkout", "-q", "main"]);
  const asked = {
    question: question([{ name: "node", version: "22" }]),
    repository,
    session: async () => null,
  };
  expect(await toolchainPullContext({ ...asked, item: item(1), host: fake.host })).toContain(
    "changes/1",
  );
  expect(fake.git.run(["diff", "--name-only", "main", "paws/toolchain"])).toBe("mise.toml");
});

test("entries that main already has open nothing", async () => {
  const fake = fakeRepository({ "mise.toml": '[tools]\nnode = "22"\n' });
  const lines: string[] = [];
  expect(
    await toolchainPullContext({
      question: question([{ name: "node", version: "22" }]),
      item: item(1),
      repository,
      host: fake.host,
      session: async () => null,
      journal: (line) => lines.push(line),
    }),
  ).toBeNull();
  expect(fake.changes).toEqual([]);
  expect(lines).toEqual([
    'toolchain_pr_failed item=item1 reason="main already declares these entries in mise.toml"',
  ]);
});

test("a failing host or an unknown repository leaves the question unchanged and journals", async () => {
  const fake = fakeRepository();
  fake.failAll();
  const lines: string[] = [];
  const asked = question([{ name: "node", version: "22" }]);
  expect(
    await toolchainPullContext({
      question: asked,
      item: item(1),
      repository,
      host: fake.host,
      session: async () => null,
      journal: (line) => lines.push(line),
    }),
  ).toBeNull();
  expect(
    await toolchainPullContext({
      question: asked,
      item: item(2),
      repository: null,
      host: null,
      session: async () => null,
      journal: (line) => lines.push(line),
    }),
  ).toBeNull();
  expect(lines).toEqual([
    'toolchain_pr_failed item=item1 reason="The host is down."',
    'toolchain_pr_failed item=item2 reason="the repository is unknown"',
  ]);
});

test("an ordinary agent question opens nothing", async () => {
  const fake = fakeRepository();
  const lines: string[] = [];
  expect(
    await toolchainPullContext({
      question: "Which database should the new table use?",
      item: item(1),
      repository,
      host: fake.host,
      session: async () => null,
      journal: (line) => lines.push(line),
    }),
  ).toBeNull();
  expect(fake.calls).toEqual([]);
  expect(lines).toEqual([]);
});

test("addToolchainEntries never adds a second [tools] header", () => {
  expect(
    addToolchainEntries("mise.toml", '[env]\nA = "1"\n', [{ name: "node", version: "22" }]),
  ).toBe('[env]\nA = "1"\n\n[tools]\nnode = "22"\n');
  expect(
    addToolchainEntries("mise.toml", '[tools]\nnode = "20"\n', [{ name: "node", version: "22" }]),
  ).toBe('[tools]\nnode = "20"\n');
});
