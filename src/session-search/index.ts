import {
  backfillItemSteps,
  claimSessionEmbeddingsSteps,
  pendingEmbeddingScopesSteps,
  saveSessionEmbeddingsSteps,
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
import {
  embedSessionText,
  helperReady,
  sessionEmbeddingProfileSteps,
  sessionEmbeddingWorkspacesSteps,
} from "../helper-models";
import {
  sessionCleaner,
  SESSION_RULES_VERSION,
  sessionPassages,
  sessionSecrets,
} from "../runner-transcripts";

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
  fetch?: typeof fetch;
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
export async function embedSessions(options: Options) {
  const { store, signal } = options;
  const enabled = batch(options);
  const workspaces = await store.run(sessionEmbeddingWorkspacesSteps);
  if (!workspaces.length) return;
  const scopes = await store.run((q) =>
    pendingEmbeddingScopesSteps(q, SESSION_RULES_VERSION, workspaces),
  );
  let clean: ReturnType<typeof sessionCleaner> | undefined;
  for (const scope of scopes) {
    signal?.throwIfAborted();
    const { workspaceId, repository } = scope;
    try {
      const profile = await store.run((q) => sessionEmbeddingProfileSteps(q, workspaceId));
      if (
        !profile ||
        !(await helperReady(store, workspaceId)) ||
        (await enabled(repository)) !== "on"
      )
        continue;
      clean ??= sessionCleaner(await sessionSecrets(store, options.secretsDir, options.env));
      const { rows, lease } = await store.transaction((q) =>
        claimSessionEmbeddingsSteps(q, scope, SESSION_RULES_VERSION),
      );
      const safe = rows.flatMap(({ id, body }) => {
        const text = clean!(body);
        return text ? [{ id, text }] : [];
      });
      if (!safe.length) continue;
      const embeddings = await embedSessionText(options, {
        workspaceId,
        profile,
        texts: safe.map((row) => row.text),
        signal,
      });
      if (!embeddings) continue;
      await store.transaction(function* (q) {
        if ((yield* sessionEmbeddingProfileSteps(q, workspaceId)) !== profile) return;
        yield* saveSessionEmbeddingsSteps(
          q,
          workspaceId,
          profile,
          lease,
          safe.map(({ id }, i) => ({ id, embedding: embeddings[i]! })),
        );
      });
    } catch {
      signal?.throwIfAborted();
      // Security: Database errors can contain complete passages and vectors.
      options.log("Could not update semantic session search.");
    }
  }
}
export { HTTP_CONTRACTS } from "./http-contracts";
export { sessionVisibility } from "./visibility";
export { sessionHostTools } from "./tools";
