import { finishCiRerunSteps, hasCiRerun, recordCiRerun, type CiRerun, type Db } from "../db";
import { rerunFailedCi, type CiRerunRequest } from "../github";

export async function rerunItemCi(options: {
  store: Db;
  itemId: string;
  label: string;
  reason: string;
  github: CiRerunRequest;
  now: () => number;
  journal?: ((line: string) => void) | undefined;
  agentTurnVersion?: number;
}) {
  const { store, itemId, agentTurnVersion } = options;
  const source = agentTurnVersion === undefined ? "automatic" : "agent";
  const claimed = { head: "" };
  const result = await rerunFailedCi({
    ...options.github,
    alreadyRerun: (head) => hasCiRerun(store, itemId, head, source),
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
      if (!(await recordCiRerun(store, row))) return false;
      claimed.head = head;
      return true;
    },
  }).catch(async (error: unknown) => {
    if (claimed.head)
      await store.run((q) => finishCiRerunSteps(q, { itemId, head: claimed.head, source }, []));
    throw error;
  });
  if (claimed.head)
    await store.run((q) =>
      finishCiRerunSteps(q, { itemId, head: claimed.head, source }, result.rerun?.runIds ?? []),
    );
  if (result.rerun)
    options.journal?.(
      `item ${options.label} CI re-run requested by ${source === "agent" ? "the agent" : "Paws"} on ${result.rerun.head.slice(0, 7)}, workflow run ${result.rerun.runIds.join(", ")}: ${JSON.stringify(options.reason)}`,
    );
  return result;
}
