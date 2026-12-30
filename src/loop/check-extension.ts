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
};
const isCheckNeed = (need: string): need is CheckNeed => Object.hasOwn(NEEDS, need);
const VERDICTS: ReadonlySet<unknown> = new Set(["pass", "send_back", "blocked"]);

/* Why: One plugin type for everything a check may use, so its limits hold for every check in the same place. */
function partsOf(needs: readonly CheckNeed[], context: VerifyContext, signal: AbortSignal) {
  const parts: { [K in CheckNeed]: () => CheckParts[K] } = {
    browser: () => ({
      open: async (side) => (await context.launchTrustedCandidate(side)) as unknown as Site,
      visit: (site, { paths, script, viewport, colorScheme }) =>
        context.visitPages({
          handle: site as unknown as ObservationHandle,
          paths,
          script,
          viewport,
          ...(colorScheme ? { colorScheme } : {}),
        }),
    }),
    evidence: () => ({
      store: (displayName, source) => context.storeEvidence({ displayName, source }),
    }),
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
