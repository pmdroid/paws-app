import { journalCaught } from "../journal";
import { stat } from "node:fs/promises";
import {
  AcpCleanupError,
  createAcpPromptLifecycle,
  reconstructAcpPrompt,
  recoverAcpConversation,
  runDir,
  type AcpConversationEntry,
  type RunAgentOptions,
  type RunAgentResult,
} from "../acp";
import { TurnAway } from "../core";
import { getConversationSteps, saveConversationSteps, type Db } from "../db";

export async function durableConversation(
  store: Db,
  itemId: string,
  runner?: (options: RunAgentOptions) => Promise<RunAgentResult>,
) {
  const stored = await store.run((q) => getConversationSteps(q, itemId));
  if (stored.blocked) throw new AcpCleanupError("Prior ACP process cleanup could not be verified");
  const history = JSON.parse(stored.entries) as AcpConversationEntry[];
  if (stored.transcript) {
    try {
      history.push(...(await recoverAcpConversation(stored.transcript, stored.transcriptOffset)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "conversation.durableConversation.push",
        itemId,
        "optional file may be absent",
      );
    }
    const entries = JSON.stringify(history);
    await store.run((q) => saveConversationSteps(q, itemId, entries, null));
  }
  const lifecycle = createAcpPromptLifecycle(history, runner);
  let active = false;
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    if (active) throw new Error("ACP prompt already running");
    active = true;
    try {
      const transcript = `${runDir(options.pawsRoot, options.runId)}/acp.jsonl`;
      const offset = await stat(transcript).then(
        (info) => info.size,
        (error: NodeJS.ErrnoException) => {
          journalCaught(
            error,
            "conversation.durableConversation.stat",
            itemId,
            "optional file may be absent",
          );
          if (error.code === "ENOENT") return 0;
          throw error;
        },
      );
      const entries = JSON.stringify([
        ...lifecycle.snapshot(),
        { kind: "request", body: options.prompt },
      ]);
      await store.run((q) => saveConversationSteps(q, itemId, entries, transcript, false, offset));
      const finish = (blocked: boolean) => {
        const finished = JSON.stringify(lifecycle.snapshot());
        return store.run((q) => saveConversationSteps(q, itemId, finished, null, blocked));
      };
      try {
        const result = await lifecycle.prompt(options);
        await finish(false);
        return result;
      } catch (error) {
        if (!(error instanceof TurnAway)) await finish(error instanceof AcpCleanupError);
        throw error;
      }
    } finally {
      active = false;
    }
  };
}

/* Invariant: The conversation of a turn that an earlier look began. Its request is already saved, and what the agent
 * said comes from the transcript of the whole turn.
 */
export async function followedConversation(
  store: Db,
  itemId: string,
  runner: (options: RunAgentOptions) => Promise<RunAgentResult>,
) {
  const stored = await store.run((q) => getConversationSteps(q, itemId));
  if (stored.blocked) throw new AcpCleanupError("Prior ACP process cleanup could not be verified");
  const history = JSON.parse(stored.entries) as AcpConversationEntry[];
  const asked = history.at(-1)?.kind === "request" ? history.pop()! : null;
  const finish = (added: AcpConversationEntry[], blocked: boolean) => {
    const entries = JSON.stringify([...history, ...(asked ? [asked] : []), ...added]);
    return store.run((q) => saveConversationSteps(q, itemId, entries, null, blocked));
  };
  return async (options: RunAgentOptions): Promise<RunAgentResult> => {
    const body = asked?.body ?? options.prompt;
    try {
      const result = await runner({ ...options, prompt: reconstructAcpPrompt(body, history) });
      if (!result.agentExited)
        throw new AcpCleanupError("ACP child did not exit; refusing another prompt");
      const path = result.transcriptPath ?? "";
      const size = await stat(path).then(
        (info) => info.size,
        () => 0,
      );
      // Why: Another control plane wrote the first part, and its file is not here.
      const from = stored.transcriptOffset <= size ? stored.transcriptOffset : 0;
      await finish(size > 0 ? await recoverAcpConversation(path, from) : [], false);
      return result;
    } catch (error) {
      if (!(error instanceof TurnAway)) await finish([], error instanceof AcpCleanupError);
      throw error;
    }
  };
}
