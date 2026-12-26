import {
  isLocalRepository,
  type CommitBot,
  type HostAnswer,
  type RepositoryAccess,
  type RepositoryId,
} from "../core";
import type { FolderCopies } from "./copies";
import type { RepositorySource } from "./types";

export const PAWS_COMMIT_BOT: CommitBot = {
  login: "paws",
  name: "Paws",
  email: "paws@paws.invalid",
};

const NO_COPY = {
  state: "refused",
  message: "Paws has no copy of this folder. Add the folder again.",
} as const;

export function createLocalAccess(copies: Pick<FolderCopies, "path" | "exists">): RepositoryAccess {
  return {
    async gitAccess(repository) {
      if (!copies.exists(repository)) return NO_COPY;
      return { state: "ready", value: { url: copies.path(repository), signIn: null } };
    },
    async bot() {
      return { state: "ready", value: PAWS_COMMIT_BOT };
    },
  };
}

export function accessByRepository(options: {
  local: RepositoryAccess;
  host: RepositoryAccess;
}): RepositoryAccess {
  const of = (repository: RepositoryId) =>
    isLocalRepository(repository) ? options.local : options.host;
  return {
    gitAccess: (repository, mode, more) => of(repository).gitAccess(repository, mode, more),
    bot: (repository, more) => of(repository).bot(repository, more),
  };
}

export function repositorySourceFor(access: Pick<RepositoryAccess, "gitAccess">) {
  return async (
    repository: RepositoryId,
    more: Readonly<{ signal?: AbortSignal }> = {},
  ): Promise<HostAnswer<RepositorySource>> => {
    const answer = await access.gitAccess(repository, "read", more);
    if (answer.state !== "ready") return answer;
    const { value } = answer;
    return {
      state: "ready",
      value: isLocalRepository(repository)
        ? { kind: "copy", path: value.url }
        : { kind: "remote", access: value },
    };
  };
}

export function createCopyCommits(copies: FolderCopies) {
  return (repository: RepositoryId) => {
    if (!isLocalRepository(repository)) throw new Error("Not a registered folder");
    const id = repository;
    return {
      ref: (name: string, signal?: AbortSignal) => copies.commitAt(id, name, signal),
      async contains(tip: string, sha: string, signal?: AbortSignal): Promise<boolean> {
        // Why: Git also fails when the two share no commit, and then the answer is no.
        const known = await copies.commitAt(id, sha, signal);
        if (!known || !(await copies.commitAt(id, tip, signal))) return false;
        const missing = await copies.git(id, ["rev-list", "--count", "-1", sha, `^${tip}`], {
          signal,
        });
        return missing.trim() === "0";
      },
      async commit(sha: string, signal?: AbortSignal) {
        const shown = await copies.git(
          id,
          ["log", "-1", "--no-show-signature", "--format=%P%n%s", "--end-of-options", sha],
          { signal },
        );
        const [parents = "", subject = ""] = shown.split("\n");
        return { subject, parents: parents.split(" ").filter(Boolean) };
      },
    };
  };
}
