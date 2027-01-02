import { journalCaught } from "./journal";
import { commitIdentityEnv } from "./commit-identity";
import { hostAddress } from "./host-address";
import type { CommitBot } from "./repository-access";

export type GitCommitPolicy = {
  bot: CommitBot;
  credit: CommitBot | null;
  /* Invariant: The id of the work, as `session_read` takes it. Absent when the repository turned the line off. */
  session?: string;
};
const COMMIT_EMAIL = /^[^\s<>@]+@[^\s<>@]+$/;

export function policyCoauthors(policy: GitCommitPolicy): CommitBot[] {
  commitIdentityEnv(policy.bot);
  if (!COMMIT_EMAIL.test(policy.bot.email)) throw new Error("Invalid commit bot email");
  const human = policy.credit;
  if (human === null) return [];
  if (!human || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(human.login))
    throw new Error("Invalid verified GitHub coauthor identity.");
  commitIdentityEnv(human);
  if (!COMMIT_EMAIL.test(human.email)) throw new Error("Invalid verified GitHub coauthor email");
  return [human];
}

const SESSION_LINE = /^Paws-Session:/i;

export function sessionTrailer(session: string): string {
  return `Paws-Session: ${session}`;
}

export function commitPolicyMessage(message: string, policy: GitCommitPolicy): string {
  const trailers = [
    ...policyCoauthors(policy).map((human) => `Co-authored-by: ${human.name} <${human.email}>`),
    ...(policy.session ? [sessionTrailer(policy.session)] : []),
  ];
  // Why: A squash summary can repeat the line of an earlier commit, and the message holds it once.
  const text = message
    .split("\n")
    .filter((line) => !SESSION_LINE.test(line))
    .join("\n")
    .trim();
  return `${text}${trailers.length ? `\n\n${trailers.join("\n")}` : ""}\n`;
}

const COAUTHOR_REJECTION =
  "Candidate attribution rejected: Co-authored-by trailers must match the consenting identities in the run policy.";

const IDENTITY_REJECTION =
  "Candidate attribution rejected: every new commit must use the authorized App bot as author and committer.";

/* Why: The message names no more than these, so a question and the next turn are about the same commits. */
export const REJECTED_COMMITS = 5;

export type CommitIdentityViolation = {
  commit: string;
  author: string;
  committer: string;
  failed: ("author" | "committer")[];
};

export type CommitAttribution = { kind: "author" | "coauthor"; commits: string[] };

export class CommitAttributionRejected extends Error {
  constructor(
    message: string,
    readonly attribution: CommitAttribution,
    readonly identities: readonly CommitIdentityViolation[] = [],
  ) {
    super(message);
  }
}

export const rejectedAttribution = (error: unknown): { attribution?: CommitAttribution } =>
  error instanceof CommitAttributionRejected ? { attribution: error.attribution } : {};

export const identityViolationText = (v: CommitIdentityViolation) =>
  `commit=${v.commit.slice(0, 12) || "unknown"} author=${v.author} committer=${v.committer} failed=${v.failed.join(",")}`;

function commitIdentityViolation(
  policy: GitCommitPolicy,
  metadata: readonly (string | undefined)[],
  commit = "",
): CommitIdentityViolation | null {
  const names = [policy.bot.name, policy.bot.login];
  const [author = "", authorEmail = "", committer = "", committerEmail = ""] = metadata;
  const bot = (name: string, email: string) =>
    metadata.length === 4 && names.includes(name) && email === policy.bot.email;
  const failed = [
    ...(bot(author, authorEmail) ? [] : ["author" as const]),
    ...(bot(committer, committerEmail) ? [] : ["committer" as const]),
  ];
  if (failed.length === 0) return null;
  return {
    commit,
    author: `${author} <${authorEmail}>`,
    committer: `${committer} <${committerEmail}>`,
    failed,
  };
}

function commitIdentityRejection(violations: readonly CommitIdentityViolation[]): string {
  const named = violations.slice(0, REJECTED_COMMITS).map(identityViolationText);
  const more = violations.length - named.length;
  return `${IDENTITY_REJECTION} Rejected ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}. Repair metadata before verification; no candidate was rewritten.`;
}

function commitTrailerRejection(
  policy: GitCommitPolicy,
  trailers: readonly string[],
  commit?: string,
): string | null {
  const expected = policyCoauthors(policy)
    .map((human) => `${human.name} <${human.email}>`)
    .sort();
  const found = [...new Set(trailers)].sort();
  if (JSON.stringify(found) === JSON.stringify(expected)) return null;
  const extra = found.filter((trailer) => !expected.includes(trailer));
  const missing = expected.filter((trailer) => !found.includes(trailer));
  const problems = [
    extra.length ? `has unexpected Co-authored-by: ${extra.join(", ")}` : "",
    missing.length ? `is missing Co-authored-by: ${missing.join(", ")}` : "",
  ].filter(Boolean);
  return `${COAUTHOR_REJECTION} ${commit ? `Commit ${commit.slice(0, 12)}` : "A commit"} ${problems.join(" and ")}; expected ${expected.length ? expected.join(", ") : "no Co-authored-by trailers"}. No candidate was rewritten.`;
}

export function commitUsesAppBot(
  policy: GitCommitPolicy,
  metadata: readonly (string | undefined)[],
): boolean {
  return commitIdentityViolation(policy, metadata) === null;
}

export function commitAttributionCheck(policy: GitCommitPolicy) {
  const identities: CommitIdentityViolation[] = [];
  let trailer: { commit: string; message: string } | null = null;
  const addTrailers = (trailers: readonly string[], commit = "") => {
    const message = trailer === null ? commitTrailerRejection(policy, trailers, commit) : null;
    if (message !== null) trailer = { commit, message };
  };
  return {
    add(metadata: readonly (string | undefined)[], trailers: readonly string[], commit?: string) {
      const identity = commitIdentityViolation(policy, metadata, commit);
      if (identity) identities.push(identity);
      else addTrailers(trailers, commit);
    },
    member(trailers: readonly string[], commit?: string) {
      const expected = policyCoauthors(policy).map((human) => `${human.name} <${human.email}>`);
      addTrailers([...trailers, ...expected], commit);
    },
    assert() {
      if (identities.length > 0) {
        const named = identities.slice(0, REJECTED_COMMITS);
        const commits = named.map(({ commit }) => commit).filter(Boolean);
        const message = commitIdentityRejection(identities);
        throw new CommitAttributionRejected(message, { kind: "author", commits }, named);
      }
      if (trailer !== null) {
        const commits = [trailer.commit].filter(Boolean);
        throw new CommitAttributionRejected(trailer.message, { kind: "coauthor", commits });
      }
    },
  };
}

export type CleanMainMergeInput = {
  parents: readonly string[];
  tree: string;
  firstParents: ReadonlySet<string>;
  onMain(sha: string): Promise<boolean>;
  mergeTree(first: string, second: string): Promise<string>;
};

export async function cleanMainMerge(input: CleanMainMergeInput): Promise<boolean> {
  const [first = "", second = ""] = input.parents;
  const sha = /^[a-f0-9]{40}$/;
  if (input.parents.length !== 2 || ![first, second, input.tree].every((id) => sha.test(id)))
    return false;
  if (!input.firstParents.has(first)) return false;
  try {
    if (!(await input.onMain(second))) return false;
    return (await input.mergeTree(first, second)).trim() === input.tree;
  } catch (error) {
    journalCaught(error, "commit-policy.cleanMainMerge", null, "rejecting the merge");
    return false;
  }
}

export function validateCommitAttribution(
  policy: GitCommitPolicy,
  metadata: readonly (string | undefined)[],
  trailers: readonly string[],
  commit?: string,
): void {
  const check = commitAttributionCheck(policy);
  check.add(metadata, trailers, commit);
  check.assert();
}

export function policyPullRequestCredit(policy: GitCommitPolicy): string {
  const [human] = policyCoauthors(policy);
  if (!human) return "";
  const url = hostAddress("account", { login: human.login });
  return `Credit: ${url ? `[@${human.login}](${url})` : `@${human.login}`}`;
}

function messageTrailers(message: string, name: RegExp): string[] {
  const block = message
    .trimEnd()
    .split(/\n\s*\n/)
    .at(-1)!
    .split("\n");
  if (block.some((line) => !/^[A-Za-z0-9-]+:[ \t]+\S/.test(line))) return [];
  return block
    .filter((line) => name.test(line))
    .map((line) => line.slice(line.indexOf(":") + 1).trim());
}

export function commitCoauthorTrailers(message: string): string[] {
  return messageTrailers(message, /^Co-authored-by:/i);
}

export function commitSessionTrailer(message: string): string | undefined {
  return messageTrailers(message, SESSION_LINE).at(-1);
}

export async function assertDescendsFromAny(
  invoke: (args: string[]) => Promise<string>,
  bases: readonly string[],
  head: string,
): Promise<void> {
  let failure: unknown;
  for (const base of bases) {
    try {
      await invoke(["merge-base", "--is-ancestor", base, head]);
      return;
    } catch (error) {
      journalCaught(error, "commit-policy.assertDescendsFromAny.invoke", null);
      failure = error;
    }
  }
  throw failure;
}

export const CHECKPOINT_COMMIT_MESSAGE = "Save work in progress so far";

export function checkpointRef(branch: string): string {
  return `refs/paws/checkpoints/${branch}`;
}

export async function checkpointStart(
  invoke: (args: string[]) => Promise<string>,
  checkpoint: string,
  bases: readonly string[],
): Promise<string> {
  const subject = (await invoke(["log", "-1", "--format=%s", checkpoint])).trim();
  const start =
    subject === CHECKPOINT_COMMIT_MESSAGE
      ? (await invoke(["rev-parse", "--verify", `${checkpoint}^1^{commit}`])).trim()
      : checkpoint;
  await assertDescendsFromAny(invoke, bases, start);
  return start;
}

export async function candidateBases(
  invoke: (args: string[]) => Promise<string>,
  base: string,
): Promise<string[]> {
  const subject = await invoke(["log", "-1", "--format=%s", base]).then(
    (out) => out.trim(),
    () => "",
  );
  if (subject !== CHECKPOINT_COMMIT_MESSAGE) return [base];
  const parent = await invoke(["rev-parse", "--verify", `${base}^`]).then(
    (out) => out.trim(),
    () => "",
  );
  return /^[a-f0-9]{40}$/.test(parent) ? [base, parent] : [base];
}
