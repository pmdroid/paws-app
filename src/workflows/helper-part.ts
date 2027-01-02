import { setTimeout as sleep } from "node:timers/promises";
import { Refused } from "../executions";
import { callHelper, type HelperHost, type HelperPick } from "../helper-models";
import type { StepParts } from "../plugins";
import { toldOf } from "./question";

type Helper = StepParts["helper"];

/* Why: At most four helper calls of a workspace run at once, so a question waits for its turn. */
const BUSY_MS = 2_000;
const SAID: Readonly<Record<string, string>> = {
  "no-provider": "The background helpers aren't set up.",
  off: "The background helpers are off.",
  limit: "The background helpers are at their monthly limit.",
  "not-installed": "The plugin of this step's inference provider isn't installed.",
  "provider-off": "The inference provider of this step is off in this workspace.",
  "no-key": "The workspace has no API key for the inference provider of this step.",
  "no-helpers": "The inference provider of this step can't answer helper questions.",
  "model-unavailable": "The inference provider doesn't offer the model of this step.",
  refused: "The inference provider refused the workspace's key.",
  "used-up": "The workspace's key at the inference provider is used up.",
};

/* Invariant: One question in each call of the step. It waits for its turn, and for nothing else. */
export function helperPart(
  host: HelperHost,
  about: Readonly<{
    workspaceId: string;
    pick: HelperPick | null;
    signal: AbortSignal;
    busyMs?: number;
  }>,
): Helper & Readonly<{ asked(): boolean }> {
  const { workspaceId, pick, signal, busyMs = BUSY_MS } = about;
  let asked = false;
  return {
    asked: () => asked,
    async ask({ task, data, answer: schema }) {
      if (asked) throw new Error("A step can ask the helper only one question.");
      asked = true;
      const { told } = toldOf({ task, data });
      const prompt = [...told, "Answer the question now, from what you have."].join("\n\n");
      for (;;) {
        let by = { provider: "", model: "" };
        const came = await callHelper(host, {
          ...{ workspaceId, purpose: "workflow", prompt, schema, signal },
          ...{ pick: pick ?? undefined, usedBy: (route) => void (by = { ...route }) },
        });
        signal.throwIfAborted();
        if ("answer" in came) return { answer: came.answer, ...by };
        const { reason } = came;
        if (reason === "invalid-answer")
          throw new Error("The helper's answer doesn't fit its form.");
        /* Why: Another try can't change any of these. Somebody has to, and the words say what. */
        if (SAID[reason]) throw new Refused(SAID[reason]);
        if (reason !== "busy") throw new Error("The background helper didn't answer.");
        await sleep(busyMs, undefined, { signal });
      }
    },
  };
}
