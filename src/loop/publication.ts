import { git, GitError } from "../acp";
import { GitCommandError, type GitExec } from "../git";
import type { CodeHost, HostCall } from "../plugins";

export type PublicationPurpose = "push" | "pr" | "merge" | "ci_rerun" | "ci_read";

export class PullRequestWithheldError extends Error {
  override readonly name = "PullRequestWithheldError";
  constructor(readonly pullNumber: number | null = null) {
    super("Paws withheld the pull request text because access to a Connections read changed");
  }
}

export type PublicationGuard = Readonly<{
  current(fresh?: boolean): Promise<void>;
  check(purpose?: PublicationPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  assertPublishable(pullNumber: number | null): Promise<void>;
  within(signal?: AbortSignal): AbortSignal;
  gitExec: GitExec;
}>;

export function publicationGuard(input: {
  signal: AbortSignal;
  gitExec?: GitExec;
  onCleanupFailure(): void | Promise<void>;
  isCurrent(fresh?: boolean): Promise<boolean>;
  assert(purpose?: PublicationPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  push?: { before(): Promise<void>; after(): Promise<void> };
  publishable?: () => Promise<boolean>;
}): PublicationGuard {
  const current = async (fresh = false) => {
    input.signal.throwIfAborted();
    if (!(await input.isCurrent(fresh))) throw new Error("The publication was superseded.");
  };
  const check: PublicationGuard["check"] = async (purpose, merging = false, fresh = false) => {
    await current(fresh);
    await input.assert(purpose, merging, fresh);
    await current(fresh);
  };
  const within = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([input.signal, signal]) : input.signal;
  const ownedGitExec: GitExec =
    input.gitExec ??
    (async (args, options) => {
      try {
        return {
          stdout: await git(args, { ...options, onCleanupFailure: input.onCleanupFailure }),
          stderr: "",
        };
      } catch (error) {
        if (error instanceof GitError) throw new GitCommandError(args, error.stderr);
        throw error;
      }
    });
  return {
    current,
    check,
    within,
    async assertPublishable(pullNumber) {
      if (input.publishable && !(await input.publishable().catch(() => false)))
        throw new PullRequestWithheldError(pullNumber);
    },
    async gitExec(args, options) {
      const pushing = args.includes("push");
      if (pushing) {
        await check("push", false, true);
        await input.push?.before();
      }
      await current();
      const result = await ownedGitExec(args, { ...options, signal: within(options.signal) });
      if (pushing) await input.push?.after();
      return result;
    },
  };
}

export type PublishingHost = Pick<
  CodeHost,
  "changes" | "codeOwners" | "requestReviewers" | "attach"
>;

/* Invariant: Every write checks again that this publication may go on, and that its text may be shown. */
export function guardCodeHost(host: PublishingHost, guard: PublicationGuard): PublishingHost {
  type Run<T> = (call: HostCall) => Promise<T>;
  const linked = (call?: HostCall) => ({ signal: guard.within(call?.signal) });
  const read = async <T>(call: HostCall | undefined, run: Run<T>) => {
    await guard.current();
    return run(linked(call));
  };
  const write = async <T>(call: HostCall | undefined, run: Run<T>) => {
    await guard.check("pr", false, true);
    return read(call, run);
  };
  const writeText = async <T>(number: number | null, call: HostCall | undefined, run: Run<T>) => {
    await guard.check("pr", false, true);
    await guard.current();
    await guard.assertPublishable(number);
    return run(linked(call));
  };
  const { changes, codeOwners, requestReviewers, attach } = host;
  return {
    changes: {
      read: (ref, call) => read(call, (on) => changes.read(ref, on)),
      find: (repository, branch, call) => read(call, (on) => changes.find(repository, branch, on)),
      open: (input, call) => writeText(null, call, (on) => changes.open(input, on)),
      edit: (ref, text, call) => writeText(ref.number, call, (on) => changes.edit(ref, text, on)),
      close: (ref, call) => writeText(ref.number, call, (on) => changes.close(ref, on)),
      comments: (ref, call) => read(call, (on) => changes.comments(ref, on)),
      comment: (ref, body, call) =>
        writeText(ref.number, call, (on) => changes.comment(ref, body, on)),
      editComment: (ref, id, body, call) =>
        writeText(ref.number, call, (on) => changes.editComment(ref, id, body, on)),
    },
    ...(codeOwners && {
      codeOwners: (repository, commit, paths, call) =>
        read(call, (on) => codeOwners(repository, commit, paths, on)),
    }),
    ...(requestReviewers && {
      requestReviewers: (ref, logins, call) =>
        write(call, (on) => requestReviewers(ref, logins, on)),
    }),
    ...(attach && {
      attach: (ref, file, call) => write(call, (on) => attach(ref, file, on)),
    }),
  };
}
