import { createFakeCodeHost, type CodeHost } from "../src/plugins";

type HostedRepository = { commit: string; files: Record<string, string>; description?: string };

/* Why: The fake code host with several repositories, and a list of what was read from them. */
export function createRepositoryHost(repositories: Record<string, HostedRepository> = {}) {
  const calls: { method: "resolve" | "list" | "read"; repository: string; target: string }[] = [];
  const fake = createFakeCodeHost();
  const missing = { state: "refused", message: "The repository doesn't exist." } as const;
  const files: CodeHost["files"] = {
    async resolve(repository, ref) {
      calls.push({ method: "resolve", repository, target: ref ?? "" });
      const found = repositories[repository];
      return found ? { state: "ready", value: { commit: found.commit } } : missing;
    },
    async list(repository, commit) {
      calls.push({ method: "list", repository, target: commit });
      const found = repositories[repository];
      if (!found) return missing;
      const value = Object.entries(found.files).map(([path, text]) => ({
        path,
        object: path,
        size: Buffer.byteLength(text),
      }));
      return { state: "ready", value };
    },
    async read(repository, _commit, file) {
      calls.push({ method: "read", repository, target: file.path });
      const text = repositories[repository]?.files[file.object];
      return text === undefined
        ? missing
        : { state: "ready", value: new TextEncoder().encode(text) };
    },
  };
  const host: CodeHost = {
    ...fake.plugin.host(fake.context, fake.connection),
    files,
    repositories: async () => ({
      state: "ready",
      value: Object.entries(repositories).map(([id, { description }]) => ({
        id,
        defaultBranch: "main",
        private: true,
        ...(description ? { description } : {}),
      })),
    }),
  };
  return { host, repositories, calls };
}
