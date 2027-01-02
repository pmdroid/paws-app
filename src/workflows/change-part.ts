import {
  copyMergeBase,
  readRepositoryCopy,
  type RepositoryCopy,
  type RepositorySource,
} from "../git";
import { Changed, Merged, Passed, Pull, type Step, type StepParts } from "../plugins";
import { list, type Definition } from "./definition";
import type { AnyCall } from "./runner";

type Change = StepParts["change"];
type Commit = Parameters<Change["read"]>[0];
type ReadChange = Awaited<ReturnType<Change["read"]>>;

export const MOST_PATCH_TEXT = 60_000;
/* Why: Git writes at least this much above each patch, so a file that can't fit isn't even asked for. */
const LEAST_HEAD = 40;
const SHA = /^[a-f0-9]{40}$/;
/* Security: Only Paws gives these. A plugin could name any commit in a contract of its own. */
const BY_PAWS = new Set([Passed.name, Pull.name, Merged.name]);
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];

const isCommit = (value: unknown): value is Commit =>
  typeof value === "object" && value !== null && "repository" in value && "commit" in value;

/* Security: The commits that Paws itself handed to this step, also the ones that a person approved. */
export function handedCommits(
  { takes }: Pick<Step, "takes">,
  file: Definition["steps"][string],
  steps: Definition["steps"],
  given: AnyCall["takes"],
): Commit[] {
  return Object.entries(takes).flatMap(([port, { contract }]) => {
    const refs = file.takes[port] === undefined ? [] : list(file.takes[port]);
    const name = contract.approves ?? contract.name;
    const byPaws =
      BY_PAWS.has(name) ||
      (name === Changed.name && refs.every((ref) => steps[ref]?.use === "paws/implement"));
    if (!byPaws) return [];
    const value: unknown = given[port];
    return (Array.isArray(value) ? value : [value])
      .map((one) => (contract.approves ? (one as { value?: unknown } | undefined)?.value : one))
      .filter(isCommit);
  });
}

type Counted = Readonly<{
  path: string;
  paths: string[];
  added: number;
  removed: number;
  text: boolean;
}>;

function countedFiles(listed: string): Counted[] {
  const files: Counted[] = [];
  const parts = listed.split("\0");
  for (let at = 0; at < parts.length - 1; at++) {
    const [added = "", removed = "", name = ""] = parts[at]!.split("\t");
    /* Invariant: A renamed file has no name here. Its old and its new name come in the next two parts. */
    const paths = name
      ? [parts[at]!.slice(added.length + removed.length + 2)]
      : parts.slice(at + 1, at + 3);
    if (!name) at += 2;
    const text = added !== "-";
    files.push({
      ...{ path: paths.at(-1)!, paths, text },
      ...{ added: text ? Number(added) : 0, removed: text ? Number(removed) : 0 },
    });
  }
  return files;
}

/* Security: A line of a file can hold these words after a lone return, and it must not count as the start of a patch. */
const START = /(?<=^|\n)(?=diff --git )/;
/* Invariant: A file that became a link or a submodule has two patches in a row, with the same first line. */
function patchesIn(shown: string) {
  const texts: string[] = [];
  const first = (text = "") => text.slice(0, text.indexOf("\n"));
  for (const text of shown.split(START).filter(Boolean))
    if (first(text) === first(texts.at(-1))) texts[texts.length - 1] += text;
    else texts.push(text);
  return texts;
}

async function readChange(
  source: RepositorySource,
  { base, commit }: Commit,
  most: number,
  signal: AbortSignal,
): Promise<ReadChange> {
  return readRepositoryCopy(source, signal, async (copy) => {
    const from = await copyMergeBase(copy, base || (await copy.readMain()), commit);
    await copy.readTrees([from, commit]);
    const read = (renames: string) => patchesOf(copy, [from, commit], most, renames);
    /* Why: In a very large change Git finds renames among few files that it didn't look for among all of them. */
    const found = (await read("-M")) ?? (await read("--no-renames"));
    if (!found) throw new Error("Paws couldn't read this change.");
    return found;
  });
}

async function patchesOf(
  copy: Pick<RepositoryCopy, "git">,
  between: readonly [string, string],
  most: number,
  renames: string,
): Promise<ReadChange | null> {
  const diff = [...DIFF, renames];
  const files = countedFiles(await copy.git([...diff, "--numstat", "-z", ...between, "--"]));
  const small = files
    .filter(({ text }) => text)
    .toSorted((a, b) => a.added + a.removed - b.added - b.removed);
  const asked = new Set<Counted>();
  let least = 0;
  for (const file of small) {
    least += LEAST_HEAD + file.added + file.removed;
    if (least > most) break;
    asked.add(file);
  }
  const patches = new Map<Counted, string>();
  if (asked.size) {
    /* Security: A file name is never read as a pattern. */
    const shown = await copy.git([
      "--literal-pathspecs",
      ...diff,
      ...[...between, "--", ...[...asked].flatMap(({ paths }) => paths)],
    ]);
    const texts = patchesIn(shown);
    const inOrder = files.filter((file) => asked.has(file));
    if (texts.length !== inOrder.length) return null;
    let left = most;
    const shortest = inOrder
      .map((file, place) => ({ file, text: texts[place]! }))
      .toSorted((a, b) => a.text.length - b.text.length);
    for (const { file, text } of shortest) {
      if (text.length > left) break;
      left -= text.length;
      patches.set(file, text);
    }
  }
  return {
    files: files.map((file) => {
      const { path, added, removed } = file;
      const patch = patches.get(file);
      return { path, added, removed, ...(patch === undefined ? {} : { patch }) };
    }),
    whole: patches.size === files.length,
  };
}

export const changePart = (
  sourceOf: (repository: string) => RepositorySource | null,
  handed: readonly Commit[],
  signal: AbortSignal,
): Change => ({
  async read(change, { most = MOST_PATCH_TEXT } = {}) {
    signal.throwIfAborted();
    const found = handed.find(
      ({ repository, base, commit }) =>
        repository === change.repository && base === change.base && commit === change.commit,
    );
    if (!found || !SHA.test(found.commit)) throw new Error("This step didn't get that commit.");
    const source = sourceOf(found.repository);
    if (!source) throw new Error(`Paws can't read ${found.repository}.`);
    return readChange(source, found, Math.max(0, Math.min(MOST_PATCH_TEXT, most)), signal);
  },
});
