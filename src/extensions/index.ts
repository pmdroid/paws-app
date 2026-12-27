import type { HostTools, RunAgentOptions } from "../acp";
import { openSecret } from "../credentials";
import { workspacePluginSwitchesSteps, readSecretSteps, type Db } from "../db";
import { journal } from "../journal";
import { pluginIdOf, readPluginSettingsSteps } from "../plugin-settings";
import {
  createPluginRegistry,
  type ExtensionContext,
  type SecretsProvider,
  type AgentToolPlugin,
  type EventSource,
  type JsonValue,
} from "../plugins";
import { secretsForRun, type RepositoryConfig } from "../repository-config";
import { bindingName, type PluginAdministration } from "../settings";

type Extension = AgentToolPlugin | SecretsProvider | EventSource;
type Scope = {
  repository: string;
  itemId: string;
  runId: string;
  role: "implementer" | "reviewer";
  signal?: AbortSignal;
};
type HostInput = Scope & {
  workspaceId: string;
  file: RepositoryConfig;
  checks: boolean;
  existing?: HostTools;
};
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error("Plugin call interrupted."));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work(), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}
export function createExtensions(store: Db, dir: string, plugins: readonly Extension[]) {
  const registry = createPluginRegistry(plugins);
  const byId = new Map(plugins.map((p) => [String(pluginIdOf(p.definition)), p]));
  async function settings(workspaceId: string, p: Extension) {
    const id = pluginIdOf(p.definition);
    return store.run(function* (q) {
      const state = yield* workspacePluginSwitchesSteps(q, workspaceId);
      if (state.off.includes(id)) return null;
      const row = yield* readPluginSettingsSteps(q, { workspaceId, definition: p.definition });
      const values = { ...p.definition.settings?.defaults, ...row.values };
      return row.revision && registry.validateConfig(id, values) ? values : null;
    });
  }
  function context(
    workspaceId: string,
    p: Extension,
    values: Record<string, JsonValue>,
    scope?: Scope,
  ): ExtensionContext {
    const signal = AbortSignal.any([
      AbortSignal.timeout(20000),
      ...(scope?.signal ? [scope.signal] : []),
    ]);
    return {
      settings: async () => values,
      now: Date.now,
      signal,
      async secret(slot) {
        const claim = p.definition.settings?.secrets?.find((s) => s.id === slot);
        if (!claim) return null;
        const name = bindingName(workspaceId, pluginIdOf(p.definition), slot, claim.credentialKind);
        const row = await store.run((q) => readSecretSteps(q, name));
        if (!row?.value) return null;
        const value = openSecret(dir, name, row.value);
        return value;
      },
    };
  }
  async function resolve(
    workspaceId: string,
    id: string,
    scope: Scope,
    refs: { name: string; ref: string }[],
  ) {
    const provider = byId.get(id);
    const values = provider && (await settings(workspaceId, provider));
    if (!provider || !("resolve" in provider) || !values)
      throw new Error("The secrets provider is unavailable.");
    const ctx = context(workspaceId, provider, values, scope);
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
  const healthChecks = new Map<
    string,
    NonNullable<PluginAdministration["checks"]> extends ReadonlyMap<string, infer F> ? F : never
  >();
  for (const [id, p] of byId) {
    if (!("resolve" in p)) continue;
    healthChecks.set(id, async (workspaceId) => {
      const values = await settings(workspaceId, p);
      if (!values) return { state: "limited", facts: [] };
      const result = (await p.check?.(context(workspaceId, p, values))) ?? [];
      return {
        state: result.every((r) => r.ok) ? "working" : "rejected",
        facts: result.map((r) => ({ name: r.label, text: r.ok ? "Ready" : "Unavailable" })),
      };
    });
  }
  async function forRun(
    input: HostInput,
  ): Promise<Pick<RunAgentOptions, "hostTools" | "runSecrets">> {
    const { workspaceId, file, checks, existing, ...scope } = input;
    const refs =
      scope.role === "implementer" ? secretsForRun(file, checks ? "checks" : "implementer") : [];
    const runSecrets = refs.length
      ? {
          values: await resolve(workspaceId, file.secrets!.provider, scope, refs),
          targets: Object.fromEntries(refs.map((r) => [r.name, r.targets])),
        }
      : undefined;
    if (checks) return { runSecrets };
    return { runSecrets, hostTools: existing };
  }
  async function inspectRepository(
    workspaceId: string,
    repository: string,
    file: RepositoryConfig,
  ) {
    if (!file.mainCommit || file.error) return null;
    const names = (target: "agent" | "checks" | "preview") =>
      secretsForRun(file, target === "agent" ? "implementer" : target)
        .filter((r) => r.targets.includes(target))
        .map((r) => r.name);
    return {
      commit: file.mainCommit,
      agent: names("agent"),
      checks: names("checks"),
      preview: names("preview"),
    };
  }
  return { checks: healthChecks, forRun, inspectRepository };
}
export type RunExtensions = ReturnType<typeof createExtensions>;
