import { mergeBaseOf, type MergeBase } from "../acp";
import {
  openReviewEscapesSteps,
  settleReviewEscapeSteps,
  type Db,
  type NotEscapeReason,
  type ReviewEscapeRecord,
} from "../db";

export type FixDiff = {
  files: string[];
  substantive: string[];
  reviewed: string[];
};

export type FixDiffReader = (accepted: string, fix: string, base: string) => Promise<FixDiff>;

const TEST_PATH = [
  /(^|\/)(tests?|__tests__|__snapshots__|spec|fixtures?)\//,
  /\.(test|spec)\.[^/]+$/,
  /(^|\/)[^/]+_test\.[^/]+$/,
];
const DOC_PATH = [
  /(^|\/)docs?\//,
  /\.(md|mdx|markdown|rst|txt|adoc)$/i,
  /(^|\/)(LICENSE|NOTICE|CHANGELOG|AUTHORS)[^/]*$/,
];

export function testOrDocPath(path: string): boolean {
  return [...TEST_PATH, ...DOC_PATH].some((pattern) => pattern.test(path));
}

export function classifyReviewEscape(
  candidate: Pick<ReviewEscapeRecord, "trigger" | "detail">,
  diff: FixDiff,
): { escape: true } | { escape: false; reason: NotEscapeReason } {
  const checks = candidate.detail.checks ?? [];
  if (candidate.trigger === "ci" && checks.length > 0 && checks.every((check) => check.failsOnBase))
    return { escape: false, reason: "flake" };
  if (diff.files.length === 0) return { escape: false, reason: "no_change" };
  const code = diff.substantive.filter((path) => !testOrDocPath(path));
  if (code.length === 0) return { escape: false, reason: "tests_docs_format" };
  if (candidate.trigger !== "ci") {
    const reviewed = new Set(diff.reviewed);
    if (!code.some((path) => reviewed.has(path))) return { escape: false, reason: "unreviewed" };
  }
  return { escape: true };
}

export async function settleReviewEscapes(
  store: Db,
  input: { itemId: string; fixHead: string; base: string; now: number; read: FixDiffReader },
): Promise<number> {
  let settled = 0;
  for (const candidate of await store.run((q) => openReviewEscapesSteps(q, input.itemId))) {
    if (candidate.acceptedHead === input.fixHead) continue;
    const diff = await input.read(candidate.acceptedHead, input.fixHead, input.base);
    const verdict = classifyReviewEscape(candidate, diff);
    const settlement = {
      fixHead: input.fixHead,
      files: diff.files,
      escape: verdict.escape,
      notEscapeReason: verdict.escape ? null : verdict.reason,
      now: input.now,
    };
    if (await store.run((q) => settleReviewEscapeSteps(q, candidate.id, settlement))) settled++;
  }
  return settled;
}

export function readFixDiff(
  git: (args: string[]) => Promise<string>,
  worktree: string,
  resolve: MergeBase = (a, b) => mergeBaseOf(worktree, a, b),
): FixDiffReader {
  return async (accepted, fix, base) => {
    const reviewedBase = await resolve(base, accepted);
    const shallow =
      (await git(["-C", worktree, "rev-parse", "--is-shallow-repository"])).trim() === "true";
    const range = [
      "--no-merges",
      "--no-renames",
      "--cherry-pick",
      "--right-only",
      "--format=",
      "--numstat",
      "-z",
      `${accepted}...${fix}`,
      `^${base}`,
    ];
    const command = shallow
      ? ["diff", "--no-renames", "--numstat", "-z", `${await resolve(accepted, fix)}..${fix}`]
      : ["log", ...range];
    const read = (...flags: string[]) =>
      git(["-C", worktree, command[0]!, ...flags, ...command.slice(1)]);
    const reviewed = `${reviewedBase}..${accepted}`;
    const [all, substantive, paths] = await Promise.all([
      read(),
      read("-w", "--ignore-blank-lines"),
      git(["-C", worktree, "diff", "--no-renames", "--name-only", "-z", reviewed]),
    ]);
    return {
      files: numstatPaths(all),
      substantive: numstatPaths(substantive),
      reviewed: [...new Set(paths.split("\0").filter((path) => path !== ""))].sort(),
    };
  };
}

function numstatPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const entry of output.split("\0")) {
    const path = entry.replace(/^\n+/, "").split("\t")[2];
    if (path) paths.add(path);
  }
  return [...paths].sort();
}
