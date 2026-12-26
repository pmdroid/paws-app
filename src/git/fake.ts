import type { CommitBot, GitAccess, HostAnswer, RepositoryAccess, RepositoryId } from "../core";

type FakeRepositoryAccess = RepositoryAccess & {
  readonly calls: string[];
  answers: Partial<Record<"read" | "write", HostAnswer<GitAccess>>>;
  onAccess?: (mode: "read" | "write") => void;
};

export function createFakeRepositoryAccess(
  remotes: Readonly<Record<RepositoryId, string>>,
  bot: CommitBot = { login: "paws[bot]", name: "Paws", email: "paws@example.invalid" },
): FakeRepositoryAccess {
  const found = <T>(repository: RepositoryId, value: (url: string) => T): HostAnswer<T> => {
    const url = remotes[repository];
    return url === undefined
      ? { state: "refused", message: `No access to ${repository}` }
      : { state: "ready", value: value(url) };
  };
  return {
    calls: [],
    answers: {},
    async gitAccess(repository, mode, options) {
      options?.signal?.throwIfAborted();
      this.calls.push(`${mode} ${repository}`);
      this.onAccess?.(mode);
      return this.answers[mode] ?? found(repository, (url) => ({ url, signIn: null }));
    },
    async bot(repository, options) {
      options?.signal?.throwIfAborted();
      return found(repository, () => bot);
    },
  };
}
