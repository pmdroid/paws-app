import type { GitHubGitReader } from "../github";
import {
  HIGH_RISK_PATHS_FILE,
  HIGH_RISK_PATHS_FILE_MAX_BYTES,
  classifyRiskByList,
  parseHighRiskPathsFile,
  type RiskClassification,
  type RiskMatch,
} from "../core";

export type RiskGit = (args: string[]) => Promise<string>;

export async function classifyCandidateRisk(input: {
  git: RiskGit;
  base: string;
  head: string;
  settingsGlobs: readonly string[];
}): Promise<RiskClassification & { matches: RiskMatch[] }> {
  return classifyPathsRisk({
    ...input,
    changed: await changedPaths(input.git, input.base, input.head),
  });
}

async function changedPaths(git: RiskGit, base: string, head: string): Promise<string[]> {
  return (await git(["diff", "--name-only", "--no-renames", "-z", base, head, "--"]))
    .split("\0")
    .filter((path) => path !== "");
}

export async function classifyPathsRisk(input: {
  git: RiskGit;
  base: string;
  changed: readonly string[];
  fileGlobs?: readonly string[];
  settingsGlobs: readonly string[];
}): Promise<RiskClassification & { matches: RiskMatch[] }> {
  const fileGlobs = input.fileGlobs ?? (await highRiskPathsFileAt(input.git, input.base)) ?? [];
  return classifyRiskByList(input.changed, { settings: input.settingsGlobs, file: fileGlobs });
}

export async function highRiskPathsFileAt(git: RiskGit, commit: string): Promise<string[] | null> {
  const listed = await git(["ls-tree", "-z", commit, "--", HIGH_RISK_PATHS_FILE]);
  if (!listed.startsWith("100")) return null;
  const text = await git(["cat-file", "blob", `${commit}:${HIGH_RISK_PATHS_FILE}`]);
  return parseHighRiskPathsFile(text.slice(0, HIGH_RISK_PATHS_FILE_MAX_BYTES));
}

export async function gitHubRiskInputs(
  reader: GitHubGitReader,
  repo: string,
  base: string,
  head: string,
): Promise<{ changed: string[]; fileGlobs: string[] }> {
  const changed = await reader.changedPaths(repo, base, head);
  if (!changed?.ok) throw readError("Candidate changed paths are unavailable", changed);
  const refill = async () => {
    const filled = await reader.fill(repo);
    if (filled !== true && filled !== false && filled.kind === "unavailable")
      throw readError("GitHub could not read the base risk policy", filled);
    return filled === true;
  };
  let listed = await reader.listBlobs(repo, base, HIGH_RISK_PATHS_FILE);
  if (!listed.ok && (await refill()))
    listed = await reader.listBlobs(repo, base, HIGH_RISK_PATHS_FILE);
  if (!listed.ok) throw readError("Base risk policy is unavailable", listed);
  const file = listed.blobs.find((entry) => entry.path === HIGH_RISK_PATHS_FILE);
  if (!file || !file.mode.startsWith("100")) return { changed: changed.paths, fileGlobs: [] };
  let read = await reader.readBlob(repo, file.object);
  if (!read.ok && (await refill())) read = await reader.readBlob(repo, file.object);
  if (!read.ok) throw readError("Base risk policy blob is unavailable", read);
  const text = new TextDecoder().decode(read.bytes.slice(0, HIGH_RISK_PATHS_FILE_MAX_BYTES));
  return { changed: changed.paths, fileGlobs: parseHighRiskPathsFile(text) };
}

function readError(message: string, failure: { kind?: string; retryAfterMs?: number } | null) {
  const error = new Error(message);
  if (failure?.kind !== "unavailable") return error;
  return Object.assign(error, { name: "GitTransportError", retryAfterMs: failure.retryAfterMs });
}
