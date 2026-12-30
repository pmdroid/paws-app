import { git, GitError } from "../acp";
import { GitCommandError, type GitExec } from "../git";
import type { CodeHost, HostCall, PublicationGuard, PublicationPurpose } from "../plugins";

export function publicationGuard(input: {
  signal: AbortSignal;
  gitExec?: GitExec;
  onCleanupFailure(): void | Promise<void>;
  isCurrent(fresh?: boolean): Promise<boolean>;
  assert(purpose?: PublicationPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  push?: { before(): Promise<void>; after(): Promise<void> };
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

/* Invariant: Every write checks again that this publication may go on. */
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
  const { changes, codeOwners, requestReviewers, attach } = host;
  return {
    changes: {
      read: (ref, call) => read(call, (on) => changes.read(ref, on)),
      find: (repository, branch, call) => read(call, (on) => changes.find(repository, branch, on)),
      markReady: (ref, call) => write(call, (on) => changes.markReady(ref, on)),
      open: (input, call) => write(call, (on) => changes.open(input, on)),
      edit: (ref, text, call) => write(call, (on) => changes.edit(ref, text, on)),
      close: (ref, call) => write(call, (on) => changes.close(ref, on)),
      comments: (ref, call) => read(call, (on) => changes.comments(ref, on)),
      comment: (ref, body, call) => write(call, (on) => changes.comment(ref, body, on)),
      editComment: (ref, id, body, call) =>
        write(call, (on) => changes.editComment(ref, id, body, on)),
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
