import { rm, writeFile } from "node:fs/promises";
import { commitPolicyMessage, repositoryIdOf, type CommitBot } from "../core";
import path from "node:path";
import type { RepositoryBinding, RepositoryId } from "../core";
import {
  defaultGitExec,
  gitTempDirectory,
  readRepositoryCopy,
  readyValue,
  remoteRefSha,
  runGitHubGit,
  type RepositoryCopy,
} from "../git";
import { journal as defaultJournal } from "../journal";
import type { CodeHost } from "../plugins";
import {
  parseToolchainQuestion,
  type ToolchainEntry,
  type ToolchainFile,
  type ToolchainQuestion,
} from "../runner-protocol";

export const TOOLCHAIN_BRANCH = "paws/toolchain";
const TOOLCHAIN_TITLE = "Declare the tools Paws runners need";

export function addToolchainEntries(
  file: ToolchainFile,
  current: string | null,
  entries: readonly ToolchainEntry[],
): string {
  const text = current ?? "";
  return file === "mise.toml" ? addMiseEntries(text, entries) : addToolVersions(text, entries);
}

function addMiseEntries(text: string, entries: readonly ToolchainEntry[]): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const header = lines.findIndex((line) => /^\s*\[tools\]\s*(#.*)?$/.test(line));
  if (header < 0) {
    const added = entries.map((entry) => `${entry.name} = "${entry.version}"`);
    const prefix = lines.length === 0 ? [] : [...lines, ""];
    return `${[...prefix, "[tools]", ...added].join("\n")}\n`;
  }
  let end = lines.findIndex((line, at) => at > header && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const table = lines.slice(header + 1, end);
  const declared = (name: string) =>
    table.some((line) => new RegExp(`^\\s*"?${escape(name)}"?\\s*=`).test(line));
  const added = entries
    .filter((entry) => !declared(entry.name))
    .map((entry) => `${entry.name} = "${entry.version}"`);
  let at = end;
  while (at > header + 1 && lines[at - 1]!.trim() === "") at--;
  lines.splice(at, 0, ...added);
  return `${lines.join("\n")}\n`;
}

function addToolVersions(text: string, entries: readonly ToolchainEntry[]): string {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  for (const entry of entries) {
    const line = `${entry.name} ${entry.version}`;
    const at = lines.findIndex((row) => new RegExp(`^\\s*${escape(entry.name)}\\s`).test(row));
    if (at < 0) lines.push(line);
    else lines[at] = line;
  }
  return `${lines.join("\n")}\n`;
}

function escape(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
}

export type ToolchainPullInput = {
  question: string;
  item: { id: string; key: string };
  repository: RepositoryBinding | null;
  host: CodeHost | null;
  session?: string | undefined;
  journal?: (line: string) => void;
};

export async function toolchainPullContext(input: ToolchainPullInput): Promise<string | null> {
  const parsed = parseToolchainQuestion(input.question);
  if (parsed === null) return null;
  const fail = (reason: string) => {
    (input.journal ?? defaultJournal)(
      `toolchain_pr_failed item=${input.item.id} reason=${JSON.stringify(reason)}`,
    );
    return null;
  };
  if (!input.repository || !input.host) return fail("the repository is unknown");
  const repository = repositoryIdOf(input.repository);
  try {
    const url = await openToolchainPull(
      parsed,
      { key: input.item.key, session: input.session },
      repository,
      input.host,
    );
    return `Paws opened ${url} with these entries. Merge it and this issue continues by itself.`;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function openToolchainPull(
  question: ToolchainQuestion,
  item: { key: string; session: string | undefined },
  repository: RepositoryId,
  host: CodeHost,
): Promise<string> {
  const found = readyValue(await host.changes.find(repository, TOOLCHAIN_BRANCH));
  const existing = found.find(({ state }) => state === "open");
  const head = await writeToolchainBranch(question, repository, host, {
    hasPull: existing !== undefined,
    session: item.session,
  });
  if (existing) return existing.url;
  const result = await host.changes.open({
    repository,
    branch: TOOLCHAIN_BRANCH,
    expectedHead: head,
    base: "main",
    title: TOOLCHAIN_TITLE,
    body: `Adds the tools that runners asked for to ${question.file} for ${item.key}. Runners install tools only from main, so the item waits until a person merges this.`,
  });
  if (result.outcome === "opened" || result.outcome === "found") return result.change.url;
  if ("message" in result) throw new Error(result.message);
  throw new Error(`no pull request for ${TOOLCHAIN_BRANCH}: ${result.outcome}`);
}

async function writeToolchainBranch(
  question: ToolchainQuestion,
  repository: RepositoryId,
  host: CodeHost,
  { hasPull, session }: { hasPull: boolean; session: string | undefined },
): Promise<string> {
  const { url, signIn } = readyValue(await host.gitAccess(repository, "write"));
  const signedIn = { token: signIn?.token ?? null, ...(signIn && { username: signIn.username }) };
  return readRepositoryCopy({ access: host, repository }, undefined, async (copy) => {
    const ref = `refs/heads/${TOOLCHAIN_BRANCH}`;
    const tip = await remoteRefSha({ url, ref, cwd: copy.dir, tokenInFile: true, ...signedIn });
    if (hasPull && tip === null) throw new Error(`${TOOLCHAIN_BRANCH} is missing`);
    const base = hasPull && tip ? tip : await copy.readMain();
    await copy.readCommits([base]);
    await copy.readTrees([base]);
    const [, object] =
      /^\S+ blob (\S+)\t/.exec(await copy.git(["ls-tree", base, question.file])) ?? [];
    const [blob] = object ? await copy.readBlobs([object]) : [];
    const current = blob ? new TextDecoder().decode(blob) : null;
    const next = addToolchainEntries(question.file, current, question.entries);
    if (next === current) {
      if (hasPull) return base;
      throw new Error(`main already declares these entries in ${question.file}`);
    }
    const bot = readyValue(await host.bot(repository));
    const message = commitPolicyMessage(`Declare the tools Paws runners need in ${question.file}`, {
      bot,
      credit: null,
      ...(session ? { session } : {}),
    });
    const head = await commitFile(copy, { base, file: question.file, content: next, bot, message });
    const staged = `refs/paws/toolchain/${head}`;
    await copy.git(["update-ref", staged, head]);
    try {
      const push = { cwd: copy.dir, refspec: `${staged}:${ref}`, lease: tip ?? "" };
      await runGitHubGit({ operation: "push", remoteUrl: url, ...signedIn, ...push });
    } finally {
      await copy.git(["update-ref", "-d", staged]);
    }
    return head;
  });
}

async function commitFile(
  copy: RepositoryCopy,
  change: { base: string; file: string; content: string; bot: CommitBot; message: string },
): Promise<string> {
  const { base, file, content, bot, message } = change;
  const dir = await gitTempDirectory("paws-toolchain-");
  const env = {
    ...copy.env,
    GIT_INDEX_FILE: path.join(dir, "index"),
    GIT_AUTHOR_NAME: bot.name,
    GIT_AUTHOR_EMAIL: bot.email,
    GIT_COMMITTER_NAME: bot.name,
    GIT_COMMITTER_EMAIL: bot.email,
  };
  const git = async (args: string[]) =>
    (await defaultGitExec()(["--git-dir", copy.dir, ...args], { cwd: dir, env })).stdout.trim();
  try {
    await writeFile(path.join(dir, "content"), content);
    const blob = await git(["hash-object", "-w", "--no-filters", "content"]);
    await git(["read-tree", base]);
    await git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
    const tree = await git(["write-tree", "--missing-ok"]);
    return await git(["commit-tree", tree, "-p", base, "-m", message]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
