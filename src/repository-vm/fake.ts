import { parseRepositoryVm, type RepositoryVm } from "./parse";
import type { RepositoryVmReader } from "./read";

export type FakeRepositoryVmReader = {
  read: RepositoryVmReader;
  calls: string[];
  files: Map<string, string>;
};

export function createFakeRepositoryVmReader(
  files: Record<string, string> = {},
): FakeRepositoryVmReader {
  const fake: FakeRepositoryVmReader = {
    calls: [],
    files: new Map(Object.entries(files)),
    read: async (repo): Promise<RepositoryVm> => {
      fake.calls.push(repo);
      const text = fake.files.get(repo);
      return text === undefined ? { packages: [] } : parseRepositoryVm(text);
    },
  };
  return fake;
}
