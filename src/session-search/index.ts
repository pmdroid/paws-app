import {
  backfillItemSteps,
  forgetRepositorySteps,
  indexedRepositoriesSteps,
  replaceSessionSteps,
  sessionBackfillSteps,
  sessionSourcesSteps,
  listAppliedTurnsForItemSteps,
  waitingSessionsSteps,
  workScopeSteps,
  type Db,
} from "../db";
import { SESSION_RULES_VERSION, sessionPassages, sessionSecrets } from "../runner-transcripts";

type Settings = { missing?: boolean; error?: string; session_search?: boolean };
export function sessionSearchState(file: Settings | undefined) {
  if (file?.error && !file.missing) return "unknown";
  return file?.session_search === false ? "off" : "on";
}

type Options = {
  store: Db;
  readConfig: (name: string) => Promise<Settings>;
  download: (runId: string, generation: number) => Promise<Buffer>;
  secretsDir: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  log: (line: string) => void;
};

function batch(options: Options) {
  const states = new Map<string, ReturnType<typeof sessionSearchState>>();
  return async (repository: string) => {
    const cached = states.get(repository);
    if (cached) return cached;
    const state = await options
      .readConfig(repository)
      .then(sessionSearchState, () => "unknown" as const);
    states.set(repository, state);
    if (state === "off")
      await options.store.transaction((q) => forgetRepositorySteps(q, repository));
    return state;
  };
}

export async function refreshSessions(options: Options) {
  const { store, signal } = options;
  const existing = await store.run(indexedRepositoriesSteps);
  const state = batch(options);
  for (const { repository } of existing) {
    signal?.throwIfAborted();
    await state(repository);
  }
  let before: { itemId: string; at: number } | undefined;
  for (;;) {
    const rows = await store.run((q) => sessionBackfillSteps(q, SESSION_RULES_VERSION, before));
    const enabled = batch(options);
    for (const row of rows) {
      signal?.throwIfAborted();
      const scope = await store.run((q) => workScopeSteps(q, row.itemId));
      if (scope && (await enabled(scope.repository)) === "on")
        await store.transaction((q) => backfillItemSteps(q, row, scope, SESSION_RULES_VERSION));
    }
    if (rows.length < 100) return;
    before = rows.at(-1);
  }
}

export async function indexSessions(options: Options) {
  const { store, signal } = options;
  let before: { itemId: string; at: number } | undefined;
  for (;;) {
    const rows = await store.run((q) => waitingSessionsSteps(q, before));
    const enabled = batch(options);
    let secrets: string[] | undefined;
    for (const row of rows) {
      signal?.throwIfAborted();
      if ((await enabled(row.repository)) !== "on") continue;
      secrets ??= await sessionSecrets(store, options.secretsDir, options.env);
      let cleaned: ReturnType<typeof sessionPassages> | null = null;
      try {
        const sources = await store.run((q) => sessionSourcesSteps(q, row));
        const turns = await store.run((q) => listAppliedTurnsForItemSteps(q, row.itemId));
        for (const turn of turns) sources.messages.push({ at: turn.createdAtMs, text: turn.body });
        const transcripts = [];
        for (const t of sources.transcripts) {
          signal?.throwIfAborted();
          transcripts.push({ at: t.at, bytes: await options.download(t.runId, t.generation) });
        }
        cleaned = sessionPassages({ ...sources, transcripts }, { secrets });
      } catch {
        signal?.throwIfAborted();
        // Security: Storage and parser errors can include transcript text or credentials.
        options.log(`Session search could not read or clean work ${row.itemId}.`);
      }
      signal?.throwIfAborted();
      try {
        await store.transaction((q) => replaceSessionSteps(q, row, cleaned, Date.now()));
      } catch {
        // Security: Database errors may contain passage text in the query parameters.
        throw new Error(`Could not save the search index for work ${row.itemId}.`);
      }
    }
    if (rows.length < 100) return;
    before = rows.at(-1);
  }
}
export { HTTP_CONTRACTS } from "./http-contracts";
export { sessionVisibility } from "./visibility";
export { sessionHostTools } from "./tools";
