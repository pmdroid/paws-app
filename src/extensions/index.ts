import type { HostTools, RunAgentOptions, SentSkill } from "../acp";
import { openSecret } from "../credentials";
import {
  workspacePluginSwitchesSteps,
  readSecretSteps,
  type Db,
  type OutboxHandler,
  type Q,
  type Steps,
} from "../db";
import { journal } from "../journal";
import {
  pluginIdOf,
  readPluginSettingsSteps,
  bindingName,
  pluginSetUpSteps,
} from "../plugin-settings";
import {
  createPluginRegistry,
  runSettingsOf,
  type ExtensionContext,
  type ReviewCompletedEvent,
  type SecretsProvider,
  type AgentToolPlugin,
  type CodeHost,
  type CodeHostEvent,
  type JsonValue,
} from "../plugins";
import { secretsForRun, type RepositoryConfig } from "../repository-config";
import { HostToolDefinitionsSchema } from "../runner-protocol";
import type { PluginCheckRun } from "../settings";
import type { InstalledExtension } from "../plugin-packages";
import { bounded } from "./bounded";
import {
  createOwnExtensions,
  type CreateIssue,
  type OwnExtensions,
  type StartWorkflows,
} from "./own";
import {
  branchEvent,
  branchFacts,
  choosesPlugin,
  createOwnEvents,
  type OwnEvent,
} from "./own-events";
import { createEventCall } from "./event-call";
import { createStatusEvents, type StatusEvents } from "./status-events";
import { createOwnHealth, healthOf } from "./own-health";
import { createOwnRequests, requestPart } from "./own-requests";
import { createSignedInRequests } from "./signed-in";
import { createOwnTools, type OwnTools } from "./own-tools";
import { createServers, failure, type AgentScope, type Used } from "./servers";

export { bounded } from "./bounded";
export { cutAnswer } from "./own-tools";
export { createPluginIssues } from "./issues";
export type { CreateIssue, OwnExtensions, Owner, StartWorkflows } from "./own";
export type { RequestPlugin, SignedInRequests } from "./signed-in";
export type { OwnEvent } from "./own-events";

type Extension = AgentToolPlugin | SecretsProvider;
type HostInput = AgentScope & {
  workspaceId: string;
  file: RepositoryConfig;
  checks: boolean;
  existing?: HostTools;
  readFile?: () => Promise<RepositoryConfig>;
  /* Why: The names of the repository's own skills, read only when a plugin brings one. */
  skillNames?: () => Promise<ReadonlySet<string>>;
};
/* Invariant: A repository's own skill always wins over a plugin's skill of the same name. */
async function freeSkills(
  offered: readonly SentSkill[],
  skillNames: HostInput["skillNames"],
  leaveOut: (what: string, reason: string) => void,
) {
  if (!offered.length) return [];
  const own = await skillNames?.().catch(() => null);
  if (!own) {
    leaveOut("plugin skills", "repository_unreadable");
    return [];
  }
  const names = new Set<string>();
  return offered.filter(({ name }) => {
    if (own.has(name)) leaveOut(name, "repository_has_its_own");
    else if (names.has(name)) leaveOut(name, "another_plugin_has_this_name");
    else return names.add(name);
    return false;
  });
}

function extensionsOf(
  store: Db,
  dir: string,
  plugins: readonly Extension[],
  own: OwnExtensions,
  ownTools: OwnTools,
) {
  const registry = createPluginRegistry(plugins);
  const kinds = new Map(plugins.map((p) => [p.definition.name, p.definition.kind]));
  const byId = new Map(plugins.map((p) => [String(pluginIdOf(p.definition)), p]));
  const readerOf = (value: string) =>
    [...byId].find(
      ([, p]) => "references" in p && p.references?.some((start) => value.startsWith(start)),
    )?.[0];
  async function settings(workspaceId: string, p: Extension) {
    const id = pluginIdOf(p.definition);
    return store.run(function* (q) {
      const state = yield* workspacePluginSwitchesSteps(q, workspaceId);
      if (state.off.includes(id)) return null;
      const row = yield* readPluginSettingsSteps(q, { workspaceId, definition: p.definition });
      const values = { ...runSettingsOf(p.definition)?.defaults, ...row.values };
      return row.revision && registry.validateConfig(id, values) ? values : null;
    });
  }
  /* Why: Work never starts without a secret that its repository names, so the work can say what is missing before it gets a machine. */
  function* secretsProblemSteps(
    q: Q,
    workspaceId: string,
    file: RepositoryConfig,
  ): Steps<string | null> {
    if (!secretsForRun(file, "implementer").length && !secretsForRun(file, "checks").length)
      return null;
    const id = file.secrets!.provider;
    const problem = (reason: string) =>
      `This repository's secrets come from the ${id.slice(id.indexOf(":") + 1)} plugin, ${reason} under Workspace › Plugins.`;
    const provider = byId.get(id);
    if (!provider || !("resolve" in provider))
      return problem("which isn't running. An admin can install or fix it");
    if ((yield* workspacePluginSwitchesSteps(q, workspaceId)).off.includes(id))
      return problem("which is turned off for this workspace. An admin can turn it on");
    // Why: A provider can have a secret that isn't always needed, so one is enough here.
    const { values, saved, secrets } = yield* pluginSetUpSteps(q, workspaceId, provider);
    return saved && values && (secrets.saved || !secrets.declared)
      ? null
      : problem("which isn't set up. An admin can finish it");
  }
  function context(
    workspaceId: string,
    p: Extension,
    values: Record<string, JsonValue>,
    also?: AbortSignal,
  ): ExtensionContext {
    const signal = AbortSignal.any([AbortSignal.timeout(20000), ...(also ? [also] : [])]);
    return {
      settings: async () => values,
      now: Date.now,
      signal,
      async secret(slot) {
        const claim = p.definition.settings?.secrets?.find((s) => s.id === slot);
        if (!claim) return null;
        const id = pluginIdOf(p.definition);
        const name = bindingName(workspaceId, id, slot, claim.credentialKind);
        const row = await store.run((q) => readSecretSteps(q, name));
        return row?.value ? openSecret(dir, name, row.value) : null;
      },
    };
  }
  async function resolve(
    workspaceId: string,
    id: string,
    scope: AgentScope,
    refs: { name: string; ref: string }[],
  ) {
    const provider = byId.get(id);
    const values = provider && (await settings(workspaceId, provider));
    if (!provider || !("resolve" in provider) || !values)
      throw new Error("The secrets provider is unavailable.");
    const ctx = context(workspaceId, provider, values, scope.signal);
    const result = await bounded(ctx.signal, () =>
      provider.resolve(ctx, {
        itemId: scope.itemId,
        runId: scope.runId,
        repository: scope.repository,
        refs: refs.map(({ name, ref }) => ({ name, ref })),
      }),
    ).catch(() => null);
    const missing = refs.filter(({ name }) => !result?.values[name]);
    if (missing.length)
      throw new Error("Unable to resolve " + missing.map((r) => r.name).join(", "));
    journal(`run_secrets run=${scope.runId} names=${refs.map((r) => r.name).join(",")}`);
    return Object.fromEntries(refs.map(({ name }) => [name, result!.values[name]!]));
  }
  const servers = createServers(store, own, async (workspaceId, value, scope) => {
    const reader = readerOf(value);
    if (!reader) return value;
    return (await resolve(workspaceId, reader, scope, [{ name: "KEY", ref: value }])).KEY!;
  });
  const providerChecks = new Map<string, PluginCheckRun>();
  for (const [id, p] of byId) {
    if (!("resolve" in p)) continue;
    providerChecks.set(id, async (workspaceId) => {
      const values = await settings(workspaceId, p);
      if (!values) return { state: "limited", facts: [] };
      return healthOf((await p.check?.(context(workspaceId, p, values))) ?? []);
    });
  }
  /* Invariant: The role `helper` is the whole choice. A helper gets each server that has it, and no agent gets a server that has only that role. */
  async function forHelper(
    workspaceId: string,
    run: Readonly<{ plugin: string; runId: string; signal: AbortSignal }>,
  ) {
    const used: Used = { definitions: [], count: 0, bytes: 0 };
    const calls = new Map<string, HostTools["call"]>();
    const skipped: { name: string; reason: string }[] = [];
    for (const [name, entry] of await servers.enabled(workspaceId)) {
      const skip = (reason: string) => {
        if (reason === "wrong_role") return;
        skipped.push({ name, reason });
        journal(
          `helper_tool skipped=${name} plugin=${run.plugin} run=${run.runId} reason=${reason}`,
        );
      };
      const scope = { ...run, role: "helper" } as const;
      for (const { definition, call } of await servers.serve(workspaceId, entry, scope, used, skip))
        calls.set(definition.name, call);
    }
    return {
      definitions: used.definitions,
      skipped,
      call: async (name: string, args: Record<string, unknown>) =>
        (await calls.get(name)?.(name, args)) ?? failure,
    };
  }
  async function forRun(
    input: HostInput,
    inspect = false,
  ): Promise<
    Pick<RunAgentOptions, "hostTools" | "runSecrets" | "extensionNotes" | "pluginSkills">
  > {
    const extensionNotes: string[] = [];
    const { workspaceId, file, checks, existing, readFile, skillNames, ...scope } = input;
    const refs =
      scope.role === "implementer" ? secretsForRun(file, checks ? "checks" : "implementer") : [];
    const runSecrets =
      !inspect && refs.length
        ? {
            values: await resolve(workspaceId, file.secrets!.provider, scope, refs),
            targets: Object.fromEntries(refs.map((r) => [r.name, r.targets])),
          }
        : undefined;
    if (checks) return { runSecrets };
    const used = { definitions: [...(existing?.definitions ?? [])], count: 0, bytes: 0 };
    const { definitions } = used;
    const calls = new Map<string, HostTools["call"]>();
    const enabled = await servers.enabled(workspaceId);
    const selected = file.plugins ?? [
      ...[...enabled]
        .filter(([, entry]) => entry.server.default_for_repositories === true)
        .map(([id]) => id),
      ...(await ownTools.defaults(workspaceId)),
    ];
    const leaveOut = (what: string, reason: string) => {
      const note = `Skipped ${what}: ${reason.replaceAll("_", " ")}.`;
      if (!extensionNotes.includes(note)) extensionNotes.push(note);
      if (!inspect) journal(`agent_tool skipped=${what} item=${scope.itemId} reason=${reason}`);
    };
    const offered: SentSkill[] = [];
    for (const selectedId of selected) {
      const entry = enabled.get(selectedId);
      const skip = (reason: string) => leaveOut(selectedId, reason);
      const extension = ownTools.find(selectedId);
      if (extension) {
        const work = { ...scope, workspaceId, file, readFile };
        const { tools, skills } = await ownTools.forWork(work, extension, skip);
        offered.push(...skills);
        // Why: The servers of one plugin differ in what they can read, so a repository names each of them.
        if (extension.extension.agent?.servers && !tools.length) skip("no_server_named");
        for (const { definition, call } of tools) {
          if (!HostToolDefinitionsSchema.safeParse([...definitions, definition]).success) {
            skip("over_budget_or_collision");
            continue;
          }
          definitions.push(definition);
          calls.set(definition.name, (_, args) => call(args as Record<string, JsonValue>));
        }
        continue;
      }
      if (!entry) {
        // Why: A plugin of another kind brings nothing for an agent, so nothing is left out.
        if (kinds.has(selectedId)) continue;
        const name = selectedId.split("/")[0]!;
        skip(
          ownTools.find(name)
            ? "not_enabled"
            : (await ownTools.stored(name))
              ? "not_running"
              : "not_installed",
        );
        continue;
      }
      for (const { definition, call } of await servers.serve(workspaceId, entry, scope, used, skip))
        calls.set(definition.name, call);
    }
    const pluginSkills = inspect ? [] : await freeSkills(offered, skillNames, leaveOut);
    const parts = {
      ...{ runSecrets, extensionNotes },
      ...(pluginSkills.length ? { pluginSkills } : {}),
    };
    if (!calls.size) return { hostTools: existing, ...parts };
    return {
      ...parts,
      hostTools: {
        definitions,
        async call(name, args) {
          return calls.get(name)?.(name, args) ?? existing?.call(name, args) ?? failure;
        },
      },
    };
  }
  async function inspectRepository(
    workspaceId: string,
    repository: string,
    file: RepositoryConfig,
  ) {
    if (!file.mainCommit || file.error) return null;
    const inspect = async (role: AgentScope["role"]) => {
      const result = await forRun(
        {
          workspaceId,
          repository,
          file,
          itemId: "settings",
          runId: "settings",
          role,
          checks: false,
        },
        true,
      );
      return {
        tools: result.hostTools?.definitions.map((d) => d.name) ?? [],
        notes: result.extensionNotes ?? [],
      };
    };
    const names = (target: "agent" | "checks" | "preview") =>
      secretsForRun(file, target === "agent" ? "implementer" : target)
        .filter((r) => r.targets.includes(target))
        .map((r) => r.name);
    return {
      commit: file.mainCommit,
      agent: names("agent"),
      checks: names("checks"),
      preview: names("preview"),
      implementer: await inspect("implementer"),
      reviewer: await inspect("reviewer"),
    };
  }
  const rules = byId.get("agent-tool:rule-suggestions");
  const suggestions =
    rules && "ruleSuggestions" in rules && rules.events.includes("review.completed") ? rules : null;
  async function reviewJob(
    workspaceId: string,
    file: RepositoryConfig,
    event: ReviewCompletedEvent,
  ) {
    if (!suggestions || !event.findings.length) return;
    const values = await settings(workspaceId, suggestions);
    if (!values?.enabled || !choosesPlugin(file, suggestions.definition.name, values)) return;
    return {
      queue: "probes.review",
      jobKey: "probes.review:" + workspaceId + ":" + event.id,
      payload: { workspaceId, event },
      maxAttempts: 8,
    };
  }
  return {
    checks: providerChecks,
    servers,
    forRun,
    forHelper,
    inspectRepository,
    secretsProblemSteps,
    suggestions,
    reviewJob,
  };
}

const STATES = ["working", "limited", "rejected"] as const;
/* Why: A plugin can have servers and say something about itself. The worst of them counts. */
const together =
  (runs: readonly PluginCheckRun[]): PluginCheckRun =>
  async (...input) => {
    const all = await Promise.all(runs.map((run) => run(...input)));
    return {
      state: STATES.findLast((state) => all.some((one) => one.state === state)) ?? all[0]!.state,
      facts: all.flatMap(({ facts }) => facts),
    };
  };

type Running = ReturnType<typeof extensionsOf>;
/* Invariant: A run keeps the plugins that it started with. `refresh` takes over the plugins that run now. */
export function createExtensions(
  store: Db,
  dir: string,
  plugins: readonly Extension[],
  installed: () => readonly InstalledExtension[] = () => [],
  createIssue?: CreateIssue,
  /* Why: Aborts when Paws stops, so plugin work that hangs doesn't hold up the stop. */
  stop: AbortSignal = new AbortController().signal,
  startWorkflows?: StartWorkflows,
  statusEvents?: StatusEvents,
) {
  const own = createOwnExtensions(store, dir, installed, createIssue, startWorkflows);
  const calls = createEventCall(store, own, stop);
  const events = createOwnEvents(store, own, calls);
  const status = statusEvents && createStatusEvents(store, own, calls, statusEvents);
  const ownTools = createOwnTools(store, own);
  let current = extensionsOf(store, dir, plugins, own, ownTools);
  const takeRequest = createOwnRequests(own, stop);
  const health = createOwnHealth(store, own, stop);
  return {
    own,
    entryTools: (...input: Parameters<Running["servers"]["entryTools"]>) =>
      current.servers.entryTools(...input),
    get checks() {
      const checks = new Map(current.checks);
      for (const one of installed()) {
        const { definition, agent, health: says } = one.extension;
        const runs = [
          ...(agent?.servers ? [current.servers.check(one)] : []),
          ...(says ? [health.check(one)] : []),
        ];
        if (runs.length) checks.set(pluginIdOf(definition), together(runs));
      }
      return checks;
    },
    get withServers() {
      return new Set(
        installed()
          .filter(({ extension }) => extension.agent?.servers)
          .map(({ extension }) => pluginIdOf(extension.definition)),
      );
    },
    get suggestions() {
      return current.suggestions;
    },
    reviewJob: (...args: Parameters<Running["reviewJob"]>) => current.reviewJob(...args),
    forRun: (...input: Parameters<Running["forRun"]>) => current.forRun(...input),
    forHelper: (...input: Parameters<Running["forHelper"]>) => current.forHelper(...input),
    inspectRepository: (...input: Parameters<Running["inspectRepository"]>) =>
      current.inspectRepository(...input),
    secretsProblemSteps: (...input: Parameters<Running["secretsProblemSteps"]>) =>
      current.secretsProblemSteps(...input),
    details: health.details,
    webhook: async (workspaceId: string, name: string, request: Request) =>
      (await takeRequest(workspaceId, name, request)) ?? new Response(null, { status: 401 }),
    signedIn: createSignedInRequests(own, stop),
    takesRequests: (name: string) => requestPart(own, name) !== undefined,
    deliverEvent: ((row, context) =>
      (row.op === "status.changed" && status ? status : events).deliver(
        row,
        context,
      )) satisfies OutboxHandler,
    /* Invariant: The plugins that get the status of work, each as a place of its own. */
    statusPlaces: async () => (await status?.places()) ?? [],
    async codeHostEvent(
      workspaceId: string,
      event: CodeHostEvent,
      host: CodeHost,
      read: (repository: string) => Promise<RepositoryConfig>,
    ) {
      if (event.kind !== "checks") return;
      if (!(await events.wanted(workspaceId, "branch.checked"))) return;
      const found = await branchFacts(event, host, read);
      if (!found) return;
      const sent = branchEvent(event.repository, found);
      await store.transaction((q) => events.sendSteps(q, workspaceId, found.file, sent));
    },
    wantsReviews: async (workspaceId: string) =>
      current.suggestions !== null || (await events.wanted(workspaceId, "review.completed")),
    /* Invariant: `saveSteps` runs in the transaction that accepts the review. */
    async reviewed(
      workspaceId: string,
      file: RepositoryConfig,
      event: OwnEvent<"review.completed">,
    ) {
      const { itemId, repository, head, findings, truncated } = event.data;
      const job = await current.reviewJob(workspaceId, file, {
        ...{ name: event.name, id: event.id, repository, itemId, head },
        occurredAtMs: event.at,
        truncated: truncated === true || findings.length > 100,
        findings: findings.slice(0, 100).map(({ reason, ...rest }) => ({ ...rest, why: reason })),
      });
      return {
        job,
        saveSteps: (q: Q) => events.sendSteps(q, workspaceId, file, event),
      };
    },
    refresh() {
      current = extensionsOf(store, dir, plugins, own, ownTools);
    },
  };
}
export type RunExtensions = Omit<ReturnType<typeof createExtensions>, "refresh">;
