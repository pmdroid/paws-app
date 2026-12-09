import { mergeBaseOf, type MergeBase } from "../acp";
import {
  openReviewEscapesSteps,
  settleReviewEscapeSteps,
  type Db,
  type NotEscapeReason,
  type ReviewEscapeRecord,
} from "../db";

/** What a fix changed between the accepted head and the head Closeout accepted after it. */
export type FixDiff = {
  /** Every file the fix's own commits touched. */
  files: string[];
  /** The files whose change is more than whitespace. */
  substantive: string[];
  /** The files of the change the independent review saw at the accepted head. */
  reviewed: string[];
};

/** Reads a fix's diff; see {@link readFixDiff}. */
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

/** A test, fixture or documentation path: a fix that only touches these is not an escape. */
export function testOrDocPath(path: string): boolean {
  return [...TEST_PATH, ...DOC_PATH].some((pattern) => pattern.test(path));
}

/**
 * Whether a fix round's candidate counts against the independent review. A CI failure that also
 * fails on main is a flake. A fix that changes nothing, or only tests, docs or whitespace, is not
 * an escape, and neither is a review or comment fix outside the files the review saw.
 */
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

/**
 * Closeout accepted `fixHead`: settle every open candidate of the item that started on an earlier
 * head with the files its fix changed. A diff that can't be read leaves the candidate open for the
 * next acceptance. The number settled.
 */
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

/**
 * The fix's diff in `worktree`. Its commits are the ones on `fix` and not on `accepted` or
 * `base`, without merges and without commits whose patch `accepted` already has, so a rebase onto
 * main counts only what the fix added.
 */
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
