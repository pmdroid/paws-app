import { repositoryIdOf, type RepositoryBinding } from "../core";
import { type Db, type WorkItemRecord } from "../db";
import type { RepositoryConfig } from "../repository-config";
import { sessionHostTools, sessionSearchState } from "../session-search";
import { workStarterSteps, type HostTools } from "./host-tools";

export async function sessionSearchToolsFor(input: {
  store: Db;
  item: WorkItemRecord;
  repository: Pick<RepositoryBinding, "owner" | "repo">;
  file?: RepositoryConfig;
  clientId: () => Promise<string>;
  secretsDir: string;
}): Promise<HostTools | undefined> {
  if (sessionSearchState(input.file) !== "on") return undefined;
  const { store, item, clientId, secretsDir } = input;
  const starter = () => store.run((q) => workStarterSteps(q, item, true));
  if (!(await starter())) return undefined;
  return sessionHostTools({
    store,
    item,
    repository: repositoryIdOf(input.repository).toLowerCase(),
    starter,
    clientId,
    secretsDir,
  });
}
