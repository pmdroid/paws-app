import { rm } from "node:fs/promises";
import { join } from "node:path";
import { mergeBaseOf, type MergeBase } from "../acp";
import { gitTempDirectory } from "../git";
import { shortCommit } from "../questions";

export type GitRead = (
  args: string[],
  options?: { env?: NodeJS.ProcessEnv; input?: string },
) => Promise<string>;

export type CandidateSize = { head: string; lines: number; files: number };

type GrownFile = { path: string; added: number; removed: number };

export type Growth = {
  current: CandidateSize;
  previous: CandidateSize | null;
  smaller: CandidateSize | null;
  limit: number;
  doubled: boolean;
};

export const DOUBLING_FLOOR = 200;

const LISTED = 40;

export async function candidateSize(
  git: GitRead,
  repo: string,
  base: string,
  head: string,
  resolve: MergeBase = (a, b) => mergeBaseOf(repo, a, b),
): Promise<CandidateSize> {
  const fork = await resolve(base, head);
  const [reviewed, changed] = await Promise.all([
    reviewedPaths(git, repo, fork, head),
    git(["-C", repo, "diff", "--numstat", "--no-renames", "-z", `${fork}..${head}`, "--"]),
  ]);
  const files = numstat(changed).filter((file) => reviewed.has(file.path));
  return {
    head,
    lines: files.reduce((total, file) => total + file.added + file.removed, 0),
    files: files.length,
  };
}

async function reviewedPaths(
  git: GitRead,
  repo: string,
  fork: string,
  head: string,
): Promise<Set<string>> {
  const snapshots = ":(exclude,glob)**/drizzle*/meta/*_snapshot.json";
  const range = `${fork}..${head}`;
  const input = await git([
    "-C",
    repo,
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    range,
    "--",
    snapshots,
  ]);
  const paths = new Set(input.split("\0").filter((path) => path !== ""));
  if (paths.size === 0) return paths;
  const folder = await gitTempDirectory("paws-attributes-");
  try {
    /* Why: Git before 2.43 ignores attr.tree, and a newer one reads the attributes of a bare
     * mirror from its HEAD. An index of the commit and a work tree make each read that commit. */
    const env = { ...process.env, GIT_INDEX_FILE: join(folder, "index"), GIT_WORK_TREE: folder };
    await git(["-C", repo, "read-tree", head], { env });
    const attributes = await git(
      ["-C", repo, "check-attr", "--cached", "--stdin", "-z", "diff", "linguist-generated"],
      { env, input },
    );
    const fields = attributes.split("\0");
    for (let at = 0; at + 2 < fields.length; at += 3) {
      const [path = "", name, value = ""] = fields.slice(at, at + 3);
      if (name === "diff" ? value === "unset" : ["set", "true"].includes(value)) paths.delete(path);
    }
    return paths;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function candidateGrowth(rounds: readonly CandidateSize[], limit: number): Growth | null {
  const current = rounds.at(-1);
  if (current === undefined || limit <= 0) return null;
  const previous = rounds.at(-2) ?? null;
  const doubled =
    previous !== null &&
    previous.lines > 0 &&
    current.lines >= DOUBLING_FLOOR &&
    current.lines >= previous.lines * 2;
  if (current.lines <= limit && !doubled) return null;
  const smaller =
    rounds
      .slice(0, -1)
      .findLast(
        (round) =>
          round.lines <= limit &&
          round.lines < current.lines &&
          (!doubled || round.lines * 2 <= current.lines),
      ) ?? null;
  return { current, previous, smaller, limit, doubled };
}

export async function narrowBackHandoff(
  git: GitRead,
  input: { repo: string; base: string; growth: Growth; findings: string },
  resolve: MergeBase = (a, b) => mergeBaseOf(input.repo, a, b),
): Promise<string> {
  const { repo, base, growth } = input;
  const { current, smaller } = growth;
  const fork = await resolve(base, current.head);
  const from = smaller?.head ?? base;
  const [candidateFiles, grown, log] = await Promise.all([
    reviewedPaths(git, repo, fork, current.head),
    git(["-C", repo, "diff", "--numstat", "--no-renames", "-z", from, current.head, "--"]),
    git(["-C", repo, "log", "--no-merges", "--format=%h %s", current.head, `^${from}`, `^${base}`]),
  ]);
  const files = numstat(grown)
    .filter((file) => candidateFiles.has(file.path))
    .sort((left, right) => right.added + right.removed - (left.added + left.removed));
  const commits = log
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const since =
    smaller === null
      ? "the base"
      : `${shortCommit(smaller.head)} (${lineCount(smaller.lines)} in ${fileCount(smaller.files)})`;
  return [
    `Paws stopped the next fix round: ${growthLine(growth)}. Agents overbuild when they answer findings with new machinery, and every new layer gives the review more to find.`,
    "Narrow the change back to the issue before you fix anything. Re-read the issue and keep only what it asks for: remove layers, abstractions, options and state the issue does not need. A finding in code you remove goes away with it. Then fix the findings that are left with the smallest change that removes their cause, and say in your final message what you removed.",
    `Added since ${since}:`,
    "Files:",
    ...listed(files.map((file) => `- ${file.path} (+${file.added} −${file.removed})`)),
    "Commits:",
    ...listed(commits.map((commit) => `- ${commit}`)),
    ...(input.findings.trim() === "" ? [] : ["Closeout's findings:", input.findings]),
  ].join("\n");
}

export function growthLine(growth: Growth): string {
  const { current, previous, limit, doubled } = growth;
  const size = `the change grew to ${lineCount(current.lines)} in ${fileCount(current.files)}`;
  const past =
    current.lines > limit ? `, past the ${limit.toLocaleString("en-US")}-line limit` : "";
  const twice =
    doubled && previous !== null
      ? `${past === "" ? "," : " and"} double the ${lineCount(previous.lines)} at ${shortCommit(previous.head)}`
      : "";
  return `${size}${past}${twice}`;
}

export function lineCount(lines: number): string {
  return `${lines.toLocaleString("en-US")} changed ${lines === 1 ? "line" : "lines"}`;
}

function fileCount(files: number): string {
  return `${files} ${files === 1 ? "file" : "files"}`;
}

function listed(lines: readonly string[]): string[] {
  if (lines.length === 0) return ["- none"];
  if (lines.length <= LISTED) return [...lines];
  return [...lines.slice(0, LISTED), `- and ${lines.length - LISTED} more`];
}

function numstat(output: string): GrownFile[] {
  return output
    .split("\0")
    .filter((line) => line !== "")
    .map((line) => {
      const [added = "", removed = "", ...path] = line.split("\t");
      return {
        path: path.join("\t"),
        added: added === "-" ? 1 : Number(added) || 0,
        removed: removed === "-" ? 0 : Number(removed) || 0,
      };
    })
    .filter((file) => file.path !== "");
}
