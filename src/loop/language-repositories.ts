import { isLocalRepository, type RepositoryAccess } from "../core";
import { readRepositoryCopy, readyValue } from "../git";
import { supportedLanguages, type HostFiles, type LanguageMatch } from "../plugins";

type Scan = { commit: string; matches: LanguageMatch[]; evidence?: Record<string, string[]> };

export function languageRepositoryReader(
  access: RepositoryAccess,
  hostFor: (name: string) => { files: Pick<HostFiles, "resolve" | "list"> } | null | undefined,
) {
  return async (
    repository: string,
    base: string | undefined,
    signal: AbortSignal,
    previous?: Scan,
  ): Promise<Scan> => {
    // Security: Only the host's default branch or the saved policy base can activate a package.
    if (!isLocalRepository(repository)) {
      const host = hostFor(repository);
      if (!host) throw new Error("No readable code host for language detection.");
      const commit =
        base ?? readyValue(await host.files.resolve(repository, null, { signal })).commit;
      if (commit === previous?.commit) return previous;
      const listed = readyValue(await host.files.list(repository, commit, { signal }));
      return { commit, ...supportedLanguages.scan(listed.map((file) => file.path)) };
    }
    return readRepositoryCopy({ access, repository }, signal, async (copy) => {
      const commit = base ?? (await copy.readMain());
      if (commit === previous?.commit) return previous;
      await copy.readCommits([commit]);
      await copy.readTrees([commit]);
      const tree = await copy.git(["ls-tree", "-r", "-z", commit]);
      const files = tree
        .split("\0")
        .filter((line) => /^100(?:644|755) blob /.test(line))
        .map((line) => line.slice(line.indexOf("\t") + 1));
      return { commit, ...supportedLanguages.scan(files) };
    });
  };
}
