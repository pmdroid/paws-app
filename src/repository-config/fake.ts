import { parseRepositoryConfig, type RepositoryConfig } from "./parse";
import type { RepositoryConfigReader } from "./read";

export type FakeRepositoryConfigReader = {
  read: RepositoryConfigReader;
  calls: string[];
  files: Map<string, string>;
};

export function createFakeRepositoryConfigReader(
  files: Record<string, string> = {},
): FakeRepositoryConfigReader {
  const fake: FakeRepositoryConfigReader = {
    calls: [],
    files: new Map(Object.entries(files)),
    read: async (repo): Promise<RepositoryConfig> => {
      fake.calls.push(repo);
      const text = fake.files.get(repo);
      return text === undefined ? { vm: { packages: [] } } : parseRepositoryConfig(text);
    },
  };
  return fake;
}
