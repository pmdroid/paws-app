import type { RepositoryReader } from "../git";
import {
  classifyRuleFiles,
  type RiskClassification,
  type RiskMatch,
  ruleFolderPaths,
  WORKFLOW_FILES,
} from "../core";
import { workflowSourcesSteps, type Q, type Steps } from "../db";
import { REPOSITORY_CONFIG_PATH, ruleFileChoice } from "../repository-config";

export type RiskGit = (args: string[]) => Promise<string>;
type CandidateReader = Pick<RepositoryReader, "changedPaths" | "fill" | "listBlobs" | "readBlob">;

/* Security: The paths of this repository that need a person before the merge. `chosen` comes from its own file on main, and `loaded` is what main's policy reads from elsewhere. */
export function* personFilesSteps(
  q: Q,
  repository: { owner: string; repo: string },
  chosen: readonly string[],
  loaded: readonly string[],
): Steps<string[]> {
  const name = `${repository.owner}/${repository.repo}`.toLowerCase();
  const sources = yield* workflowSourcesSteps(q);
  const configures = sources.some((one) => one.repository.toLowerCase() === name);
  return [...ruleFolderPaths(chosen), ...loaded, ...(configures ? [WORKFLOW_FILES] : [])];
}

/* Security: `person` comes from main. A change to the choice itself always asks a person, whatever main says about its folder. */
export async function classifyPathsRisk(input: {
  git: RiskGit;
  base: string;
  head: string;
  changed: readonly string[];
  choiceChanged?: boolean;
  person: readonly string[];
}): Promise<RiskClassification & { matches: RiskMatch[] }> {
  const { git, base, head, changed, person } = input;
  const choiceChanged =
    input.choiceChanged ??
    (changed.includes(REPOSITORY_CONFIG_PATH) &&
      choiceMoved(await choiceAt(git, base), await choiceAt(git, head)));
  return classifyRuleFiles(changed, person, choiceChanged ? REPOSITORY_CONFIG_PATH : null);
}

/* Security: Null means that the file can't be compared. That never counts as unchanged. */
const choiceMoved = (base: string | null, head: string | null) =>
  base === null || head === null || base !== head;

const NO_CHOICE = ruleFileChoice("version: 1\n");

async function choiceAt(git: RiskGit, commit: string): Promise<string | null> {
  const listed = await git(["ls-tree", "-z", commit, "--", REPOSITORY_CONFIG_PATH]);
  if (listed === "") return NO_CHOICE;
  if (!listed.startsWith("100")) return null;
  return ruleFileChoice(await git(["cat-file", "blob", `${commit}:${REPOSITORY_CONFIG_PATH}`]));
}

export async function candidateRiskInputs(
  reader: CandidateReader,
  repo: string,
  base: string,
  head: string,
): Promise<{ changed: string[]; choiceChanged: boolean }> {
  const read = await reader.changedPaths(repo, base, head);
  if (!read?.ok) throw readError("Candidate changed paths are unavailable", read);
  const changed = read.paths;
  if (!changed.includes(REPOSITORY_CONFIG_PATH)) return { changed, choiceChanged: false };
  return {
    changed,
    choiceChanged: choiceMoved(
      await storedChoiceAt(reader, repo, base),
      await storedChoiceAt(reader, repo, head),
    ),
  };
}

async function storedChoiceAt(
  reader: CandidateReader,
  repo: string,
  commit: string,
): Promise<string | null> {
  const refill = async () => {
    const filled = await reader.fill(repo);
    if (filled !== true && filled !== false && filled.kind === "unavailable")
      throw readError(`${REPOSITORY_CONFIG_PATH} could not be read`, filled);
    return filled === true;
  };
  let listed = await reader.listBlobs(repo, commit, REPOSITORY_CONFIG_PATH);
  if (!listed.ok && (await refill()))
    listed = await reader.listBlobs(repo, commit, REPOSITORY_CONFIG_PATH);
  if (!listed.ok) throw readError(`${REPOSITORY_CONFIG_PATH} is unavailable`, listed);
  const file = listed.blobs.find((entry) => entry.path === REPOSITORY_CONFIG_PATH);
  if (!file) return NO_CHOICE;
  if (!file.mode.startsWith("100")) return null;
  let read = await reader.readBlob(repo, file.object);
  if (!read.ok && (await refill())) read = await reader.readBlob(repo, file.object);
  if (!read.ok) throw readError(`${REPOSITORY_CONFIG_PATH} is unavailable`, read);
  return ruleFileChoice(new TextDecoder().decode(read.bytes));
}

function readError(message: string, failure: { kind?: string; retryAfterMs?: number } | null) {
  const error = new Error(message);
  if (failure?.kind !== "unavailable") return error;
  return Object.assign(error, { name: "GitTransportError", retryAfterMs: failure.retryAfterMs });
}
