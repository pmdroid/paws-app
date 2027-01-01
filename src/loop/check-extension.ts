import type {
  CheckExtension,
  CheckInput,
  CheckNeed,
  CheckParts,
  JsonValue,
  ObservationHandle,
  Site,
  StageNeed,
  StagePlugin,
  VerifyContext,
  VerifyInput,
  VerifyVerdict,
} from "../plugins";

export type CheckTurn = Readonly<{ signal: AbortSignal; checkId: string }>;

const NEEDS: Readonly<Record<CheckNeed, readonly StageNeed[]>> = {
  browser: ["launchTrustedCandidate", "visitPages"],
  evidence: ["storeEvidence"],
  compare: ["compareScreenshots"],
  progress: ["reportProgress"],
  agentEvidence: ["readAgentEvidence"],
  changes: ["readChanges"],
  reviews: ["readReviews"],
  programs: ["runTool"],
};
const isCheckNeed = (need: string): need is CheckNeed => Object.hasOwn(NEEDS, need);
const VERDICTS: ReadonlySet<unknown> = new Set(["pass", "needs_approval", "send_back", "blocked"]);

/* Why: One plugin type for everything a check may use, so its limits hold for every check in the same place. */
function partsOf(needs: readonly CheckNeed[], context: VerifyContext, signal: AbortSignal) {
  // Why: The plugin holds only the name of an open copy, because it can't get the copy itself.
  const sites = new Map<string, ObservationHandle>();
  const handleOf = (site: Site) => {
    const handle = sites.get((site as unknown as { id: string }).id);
    if (!handle) throw new Error("The check visited a copy that it didn't open.");
    return handle;
  };
  const parts: { [K in CheckNeed]: () => CheckParts[K] } = {
    browser: () => ({
      async open(side) {
        const id = crypto.randomUUID();
        sites.set(id, await context.launchTrustedCandidate(side));
        return Object.freeze({ id }) as unknown as Site;
      },
      async visit(site, request) {
        const { paths, script, viewport, colorScheme } = request;
        const { fixedTime, disableAnimations, ignoreSelectors } = request;
        return context.visitPages({
          handle: handleOf(site),
          paths,
          script,
          viewport,
          ...(colorScheme ? { colorScheme } : {}),
          ...(fixedTime === undefined ? {} : { fixedTime }),
          ...(disableAnimations === undefined ? {} : { disableAnimations }),
          ...(ignoreSelectors === undefined ? {} : { ignoreSelectors }),
        });
      },
    }),
    evidence: () => ({
      store: (displayName, source) => context.storeEvidence({ displayName, source }),
    }),
    compare: () => ({
      pictures: (before, after) => context.compareScreenshots(before, after),
    }),
    progress: () => ({ report: (note) => context.reportProgress(note) }),
    agentEvidence: () => ({ read: (checkId) => context.readAgentEvidence(checkId) }),
    changes: () => ({ matched: () => context.readChanges() }),
    reviews: () => ({ results: () => context.readReviews() }),
    programs: () => ({ run: ({ tool, args, on }) => context.runTool({ tool, args, on }) }),
  };
  return Object.freeze({
    ...Object.fromEntries(needs.map((need) => [need, Object.freeze(parts[need]())])),
    signal,
  }) as Readonly<CheckParts & { signal: AbortSignal }>;
}

const isExtension = (plugin: StagePlugin<StageNeed> | CheckExtension): plugin is CheckExtension =>
  plugin.definition.kind === "extension";

/* Why: The one place that runs checks takes stages. An extension becomes one here, with the same limits. */
export function checkStage(plugin: StagePlugin<StageNeed> | CheckExtension) {
  if (!isExtension(plugin))
    return {
      definition: plugin.definition,
      phase: plugin.phase,
      run: (input: VerifyInput, context: VerifyContext, _turn: CheckTurn) =>
        plugin.run(input, context),
    };
  const { needs: declared, ...rest } = plugin.definition;
  const needs = declared.filter(isCheckNeed);
  return {
    definition: {
      ...rest,
      kind: "stage" as const,
      needs: needs.flatMap((need) => NEEDS[need]),
      configSchema: plugin.definition.configSchema as JsonValue & (boolean | object),
    } as StagePlugin<StageNeed>["definition"],
    phase: "verify" as const,
    async run(
      input: VerifyInput,
      context: VerifyContext,
      { signal, checkId }: CheckTurn,
    ): Promise<VerifyVerdict> {
      const { itemId, attemptId, round, repository, base, head, config } = input;
      const given: CheckInput = {
        ...{ itemId, checkId, attemptId, round, repository, base, head, config },
      };
      const verdict = await plugin.check.run(partsOf(needs, context, signal), Object.freeze(given));
      if (!VERDICTS.has(verdict?.kind)) throw new Error("The check returned an unknown verdict");
      return verdict as VerifyVerdict;
    },
  };
}
