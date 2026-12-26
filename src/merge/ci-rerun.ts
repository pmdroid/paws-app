import {
  finishCiRerunSteps,
  ciRerunLimitReachedSteps,
  claimCiRerun,
  type CiRerun,
  type Db,
} from "../db";
import type { CiRerunClaims, CiRerunResult } from "./result";

export async function rerunItemCi(options: {
  store: Db;
  itemId: string;
  label: string;
  reason: string;
  rerun: (claims: CiRerunClaims) => Promise<CiRerunResult>;
  now: () => number;
  journal?: ((line: string) => void) | undefined;
  agentTurnVersion?: number;
  limit?: number | undefined;
  infrastructure?: true;
}) {
  const { store, itemId, agentTurnVersion } = options;
  const source = options.infrastructure
    ? "infrastructure"
    : agentTurnVersion === undefined
      ? "automatic"
      : "agent";
  const claimed = { head: "" };
  const claims: CiRerunClaims = {
    alreadyRerun: (head) =>
      store.run((q) => ciRerunLimitReachedSteps(q, itemId, head, source, options.limit)),
    claimRerun: async (head) => {
      const row: CiRerun = {
        itemId,
        head,
        source,
        ...(agentTurnVersion === undefined ? {} : { agentTurnVersion }),
        runIds: [],
        reason: options.reason,
        at: options.now(),
      };
      if (!(await claimCiRerun(store, row, options.limit))) return false;
      claimed.head = head;
      return true;
    },
  };
  const result = await options.rerun(claims).catch(async (error: unknown) => {
    if (claimed.head)
      await store.transaction((q) =>
        finishCiRerunSteps(q, { itemId, head: claimed.head, source }, []),
      );
    throw error;
  });
  if (claimed.head)
    await store.transaction((q) =>
      finishCiRerunSteps(q, { itemId, head: claimed.head, source }, result.rerun?.runIds ?? []),
    );
  if (result.rerun && source === "infrastructure")
    options.journal?.(
      `item ${options.label} CI re-run for infrastructure failure on ${result.rerun.head.slice(0, 7)}`,
    );
  else if (result.rerun)
    options.journal?.(
      `item ${options.label} CI re-run requested by ${source === "agent" ? "the agent" : "Paws"} on ${result.rerun.head.slice(0, 7)}, workflow run ${result.rerun.runIds.join(", ")}: ${JSON.stringify(options.reason)}`,
    );
  return result;
}
