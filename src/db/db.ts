import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type {
  InferenceHelpers,
  InferenceProtocol,
  ModelFamily,
  VmProviderCatalogue,
} from "../core";
import type { RunnerPluginAgentTarget } from "../runner-protocol";
import * as pgSchema from "./schema-pg";
import type { TrackerSession } from "./tracker-session";

export type PgOrm = PgDatabase<PgQueryResultHKT, typeof pgSchema>;

type Step =
  | { readonly kind: "all" | "one" | "exec"; readonly query: unknown }
  | { readonly kind: "transaction"; readonly body: Body<unknown> };

export type Steps<T> = Generator<Step, T, unknown>;

type Body<T> = (q: Q) => Steps<T>;

/* Why: What an installed agent declares about one of its sign-ins, for the code that places work and reads accounts. */
export type SignInFacts = {
  id: string;
  provider: string;
  renewable: boolean;
  label?: string;
  models?: readonly string[];
  neededSetting?: string;
  quotaRecheckMs?: number;
};

export type InferenceCatalogue = {
  readonly defaultHelperProvider?: Readonly<{ name: string; label: string }>;
  // Invariant: Undefined for an agent that isn't installed.
  agent(id: string):
    | Readonly<{
        usualProvider: string;
        ownProvider?: string;
        protocols: readonly InferenceProtocol[];
        modelNote?(model: string): string | null;
      }>
    | undefined;
  // Invariant: The running providers. One without an address takes no API key.
  readonly providers: readonly CatalogueProvider[];
  // Invariant: Providers that are being removed. Only work that is already assigned may use them.
  readonly leaving?: readonly CatalogueProvider[];
};

type CatalogueProvider = Readonly<{
  helpers?: InferenceHelpers;
  name: string;
  label: string;
  endpoints: Readonly<Partial<Record<InferenceProtocol, string>>>;
}>;

/* Why: What the plugin of an installed agent declares, for all code that decides by agent. */
export type AgentFacts = Readonly<{
  label: string;
  // Security: True only for a package of Paws' own. Another agent signs in and launches by stricter rules.
  own: boolean;
  review: "command" | "session" | null;
  // Invariant: Null for an agent that can't use a model through another company's provider.
  route: Readonly<{ full: boolean; reviews: boolean }> | null;
  // Why: Its sessions are in a database that every turn gets its own copy of, so only the session of the same VM fits.
  turnDatabase: boolean;
  // Why: What starts a review inside a session.
  reviewCommand?: string;
  modelFamily?(model: string): ModelFamily | null;
}>;

/* Invariant: Holds every installed agent by its ID, and no other. */
type AgentProviders = () => ReadonlyMap<string, AgentFacts>;
export type Q = {
  readonly transactionScope?: object;
  readonly agentProviders?: AgentProviders;
  /* Why: Work that is already assigned may still use an agent that is being removed. */
  readonly workspaceAgents?: (
    workspaceId: string,
    assigned?: boolean,
  ) => readonly {
    id: string;
    label: string;
    version: string;
    program?: RunnerPluginAgentTarget | null;
  }[];
  readonly inference?: InferenceCatalogue;
  readonly vmProviders?: readonly VmProviderCatalogue[];
  /* Why: What people call each running issue source, by its name. */
  readonly trackerLabels?: ReadonlyMap<string, string>;
  /* Why: The trackers' plugins declare these settings, and the database module knows no plugins. */
  readonly trackerSession?: (q: Q, itemId: string) => Steps<TrackerSession>;
  /* Security: Which of this work is from a tracker that an admin allows to get words of workflow files. Without it, none. */
  readonly trackerWords?: (q: Q, itemIds: readonly string[]) => Steps<ReadonlySet<string>>;
  /* Why: Whether new work of this workspace gets a tracker issue before it starts. Without it, none does. */
  readonly newIssues?: (q: Q, workspaceId: string) => Steps<boolean>;
  readonly signIns?: (agent: string) => readonly SignInFacts[] | undefined;
  readonly orm: PgOrm;
  readonly t: typeof pgSchema;
  all<R>(query: PromiseLike<R[]>): Steps<R[]>;
  one<R>(query: PromiseLike<R[]>): Steps<R | undefined>;
  exec(query: PromiseLike<unknown>): Steps<void>;
  transaction<T>(body: Body<T>): Steps<T>;
};

type Runs = {
  run<T>(body: Body<T>): Promise<T>;
  transaction<T>(body: Body<T>): Promise<T>;
};

export type Db = Runs & {
  readonly orm: PgOrm;
  readonly inference?: InferenceCatalogue;
  readonly agentProviders?: AgentProviders;
};

const committedHooks = new WeakMap<Q, (() => void)[]>();

export function afterCommit(q: Q, hook: () => void): void {
  const hooks = committedHooks.get(q);
  if (hooks === undefined) queueMicrotask(hook);
  else hooks.push(hook);
}

type ProviderContext = Pick<
  Q,
  | "transactionScope"
  | "workspaceAgents"
  | "agentProviders"
  | "vmProviders"
  | "signIns"
  | "inference"
  | "trackerLabels"
  | "trackerSession"
  | "trackerWords"
  | "newIssues"
>;
function queries(handle: unknown, hooks: (() => void)[], providers: ProviderContext): Q {
  const q: Q = {
    ...providers,
    orm: handle as PgOrm,
    t: pgSchema,
    *all<R>(query: PromiseLike<R[]>) {
      return (yield { kind: "all", query }) as R[];
    },
    *one<R>(query: PromiseLike<R[]>) {
      return (yield { kind: "one", query }) as R | undefined;
    },
    *exec(query: PromiseLike<unknown>) {
      yield { kind: "exec", query };
    },
    *transaction<T>(body: Body<T>) {
      return (yield { kind: "transaction", body: body as Body<unknown> }) as T;
    },
  };
  committedHooks.set(q, hooks);
  return q;
}

async function drivePg<T>(
  pg: PgOrm,
  body: Body<T>,
  hooks: (() => void)[],
  providers: ProviderContext,
): Promise<T> {
  const steps = body(queries(pg, hooks, providers));
  const perform = async (step: Step): Promise<unknown> => {
    if (step.kind === "transaction") {
      const inner: (() => void)[] = [];
      const scope = providers.transactionScope ? providers : { ...providers, transactionScope: {} };
      const value = await pg.transaction((tx) => drivePg(tx, step.body, inner, scope));
      hooks.push(...inner);
      return value;
    }
    const rows = await (step.query as PromiseLike<unknown>);
    if (step.kind === "exec") return undefined;
    return step.kind === "all" ? rows : (rows as unknown[])[0];
  };
  let next = steps.next();
  while (!next.done) {
    let value: unknown;
    try {
      value = await perform(next.value);
    } catch (error) {
      next = steps.throw(error);
      continue;
    }
    next = steps.next(value);
  }
  return next.value;
}

async function committed<T>(
  work: (hooks: (() => void)[]) => Promise<T>,
  autocommit = false,
): Promise<T> {
  const hooks: (() => void)[] = [];
  try {
    const value = await work(hooks);
    if (!autocommit) for (const hook of hooks) hook();
    return value;
  } finally {
    if (autocommit) for (const hook of hooks) hook();
  }
}

export function postgresDb(
  pg: PgOrm,
  agentProviders?: AgentProviders,
  vmProviders?: Q["vmProviders"],
  signIns?: Q["signIns"],
  workspaceAgents?: Q["workspaceAgents"],
  inference?: InferenceCatalogue,
  trackerLabels?: Q["trackerLabels"],
  trackerSession?: Q["trackerSession"],
  trackerWords?: Q["trackerWords"],
  newIssues?: Q["newIssues"],
): Db {
  const providers = {
    ...{ agentProviders, vmProviders, signIns, workspaceAgents, inference, trackerLabels },
    ...{ trackerSession, trackerWords, newIssues },
  };
  return {
    orm: pg,
    inference,
    agentProviders,
    run: (body) => committed((hooks) => drivePg(pg, body, hooks, providers), true),
    transaction: (body) =>
      committed((hooks) =>
        pg.transaction((tx) => drivePg(tx, body, hooks, { ...providers, transactionScope: {} })),
      ),
  };
}

export function observeDb<D extends Db>(
  db: D,
  record: (ms: number, site: string) => void,
  now: () => number = () => performance.now(),
): D {
  const timed = async <T>(body: Body<T>, work: () => Promise<T>): Promise<T> => {
    const at = now();
    try {
      return await work();
    } finally {
      record(now() - at, body.name || "anonymous");
    }
  };
  return {
    ...db,
    run: (body) => timed(body, () => db.run(body)),
    transaction: (body) => timed(body, () => db.transaction(body)),
  };
}

export function* syncSteps<T>(work: () => T): Steps<T> {
  yield* [];
  return work();
}
