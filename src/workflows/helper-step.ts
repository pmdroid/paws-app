import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { bookHelperQuestionSteps, whileJobSlotReleased, type Db, type Execution } from "../db";
import { Refused, type ExecutionKind } from "../executions";
import { bounded, cutAnswer } from "../extensions";
import { callHelper, type HelperHost } from "../helper-models";
import type { GitReader } from "../closeout-spec";
import { CODE_TOOLS, codeTools } from "./code";
import type { Offered } from "./kit";
import { toldOf, withoutPrivate } from "./question";
import { checkedResult } from "./results";
import { callStepSteps, doingOf } from "./run-step";

type Tools = Readonly<{
  definitions: readonly Readonly<{ name: string; description: string; inputSchema: unknown }>[];
  call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Readonly<{ text: string; isError?: boolean }>>;
}>;
export type HelperTools = (
  workspaceId: string,
  run: Readonly<{ plugin: string; runId: string; signal: AbortSignal }>,
) => Promise<Tools>;

export const HELPER_LIMITS = {
  /* Why: One workspace shares it, so a flood of tickets can't use up the helper. */
  aDay: 100,
  steps: 8,
  calls: 12,
  ms: 180_000,
  tokens: 150_000,
  /* Why: At most four helper calls of a workspace run at once, so a question waits for its turn. */
  busyMs: 2_000,
  turnMs: 60_000,
};
const TOOL_ANSWER_BYTES = 8_192;
const CALL_TEXT = 2_000;
/* Why: The rest of the time and the tokens belongs to the answer, so a question that reads a lot still gets one. */
const FOR_READING = 2 / 3;

const Calls = z.strictObject({
  calls: z.array(z.strictObject({ tool: z.string(), arguments: z.string() })),
});

const OFF = new Set([
  "off",
  "no-provider",
  "no-helpers",
  "model-unavailable",
  "not-installed",
  "provider-off",
  "no-key",
]);
class Stopped extends Error {}

const argsOf = (text: string): Record<string, unknown> | null => {
  try {
    const args: unknown = JSON.parse(text);
    return typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
};

const dayStart = (now: number) => new Date(now).setUTCHours(0, 0, 0, 0);
const tomorrow = (now: number) => dayStart(now) + 86_400_000;

type Question = Readonly<{
  workspaceId: string;
  task: string;
  data: string;
  hint?: string;
  answer: z.ZodType;
  tools: Tools | null;
}>;

async function answerOf(
  host: HelperHost,
  limits: typeof HELPER_LIMITS,
  { workspaceId, task, data, hint, answer, tools }: Question,
  deadline: AbortSignal,
  spending: { tokens: number; waits: boolean },
): Promise<unknown> {
  const { told, quoted } = toldOf({ task, data, hint });

  async function step<T>(prompt: string, schema: z.ZodType<T>) {
    for (;;) {
      if (spending.tokens >= limits.tokens)
        throw new Refused("The helper read as much as it may for one question.");
      const spent = (n: number) => void (spending.tokens += n);
      const came = await callHelper(host, {
        ...{ workspaceId, purpose: "workflow", prompt, schema, signal: deadline, spent },
      });
      spending.waits = "reason" in came && came.reason === "busy";
      if ("answer" in came || came.reason === "invalid-answer") return came;
      if (OFF.has(came.reason)) throw new Refused("The background helper is off.");
      if (came.reason === "limit") throw new Stopped("The background helper is at its limit.");
      if (came.reason !== "busy") throw new Error("The background helper didn't answer.");
      await sleep(limits.busyMs, undefined, { signal: deadline });
    }
  }

  const until = Date.now() + limits.ms * FOR_READING;
  if (tools?.definitions.length) {
    const how = [
      "You can read more with these tools before you answer. Only these tools exist:",
      ...tools.definitions.map(({ name, description, inputSchema }) =>
        JSON.stringify({ name, description, arguments: inputSchema }),
      ),
      'Reply with the calls that you need now, each with its arguments as JSON text. Reply with {"calls":[]} once you know enough.',
    ].join("\n");
    let left = limits.calls;
    for (
      let round = 0;
      round < limits.steps && left > 0 && spending.tokens < limits.tokens * FOR_READING;
      round++
    ) {
      if (Date.now() >= until) break;
      const next = await step([...told, how].join("\n\n"), Calls);
      // Why: A model that can't ask for a tool in the right form may still answer.
      if (!("answer" in next)) break;
      const wanted = next.answer.calls.slice(0, left);
      if (!wanted.length) break;
      left -= wanted.length;
      for (const { tool, arguments: text } of wanted) {
        deadline.throwIfAborted();
        const args = argsOf(text);
        /* Security: Only a tool that was offered can be called, whatever a text asks the model to name. */
        const known = tools.definitions.some(({ name }) => name === tool);
        const got =
          known && args
            ? await bounded(deadline, () => tools.call(tool, args))
            : {
                text: "There is no such tool, or its arguments aren't a JSON object.",
                isError: true,
              };
        const kept = cutAnswer(withoutPrivate(got.text), TOOL_ANSWER_BYTES);
        const asked = withoutPrivate(`${tool} ${text}`).slice(0, CALL_TEXT);
        told.push(
          `Your call:\n${quoted(asked)}\n${got.isError ? "It failed" : "It answered"}:\n${quoted(kept)}`,
        );
      }
    }
  }
  const last = [...told, "Answer the question now, from what you have. You get no more tools."];
  const came = await step(last.join("\n\n"), answer);
  if (!("answer" in came)) throw new Error("The helper's answer doesn't fit its form.");
  return came.answer;
}

export function askKind(options: {
  host: HelperHost;
  store: Db;
  kitOf(workspaceId: string): Promise<Offered>;
  tools: HelperTools;
  /* Why: A new one for each question, so what it read is gone with it. */
  openReader(signal: AbortSignal): { reader: GitReader; pathOf(repository: string): string };
  ended(execution: Execution): Promise<void>;
  now(): number;
  limits?: Partial<typeof HELPER_LIMITS>;
}): ExecutionKind {
  const { host, store, kitOf, openReader, ended, now } = options;
  const limits = { ...HELPER_LIMITS, ...options.limits };

  async function offered(
    execution: Execution,
    plugin: string,
    { code, tools }: { code?: true; tools?: true },
    repositories: readonly string[],
    signal: AbortSignal,
  ): Promise<Tools | null> {
    const { workspaceId, id: runId } = execution;
    const theirs = tools ? await options.tools(workspaceId, { plugin, runId, signal }) : null;
    if (!code || !repositories.length) return theirs;
    const { reader, pathOf } = openReader(signal);
    const read = codeTools(reader, repositories, pathOf);
    const names = new Set(CODE_TOOLS.map(({ name }) => name));
    return {
      definitions: [
        ...CODE_TOOLS,
        ...(theirs?.definitions.filter(({ name }) => !names.has(name)) ?? []),
      ],
      call: (name, args) => (names.has(name) ? read(name, args) : theirs!.call(name, args)),
    };
  }

  return {
    ended,
    async run(execution, signal, _send, hold) {
      const { run, id, step, call, hint } = await doingOf(store, kitOf, execution);
      const { ask } = step;
      if (!ask) throw new Refused("This step asks the helper nothing.");
      const { workspaceId } = execution;
      const at = now();
      await store.transaction((q) => callStepSteps(q, hold, execution, null, at));
      const day = { since: dayStart(at), most: limits.aDay };
      if (!(await store.transaction((q) => bookHelperQuestionSteps(q, execution, day))))
        return {
          later: tomorrow(at),
          reason: `The helper answered ${limits.aDay} questions today.`,
        };
      const { repositories, steps } = run.definition;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(limits.ms)]);
      const spending = { tokens: 0, waits: false };
      try {
        const said = await whileJobSlotReleased(() =>
          bounded(deadline, async () => {
            const plugin = steps[id]!.use.split("/")[0]!;
            const tools = await offered(execution, plugin, ask, repositories, deadline);
            const question = ask.question(call, repositories);
            return answerOf(
              host,
              limits,
              { workspaceId, ...question, ...(hint ? { hint } : {}), answer: ask.answer, tools },
              deadline,
              spending,
            );
          }),
        );
        const came = ask.settle(said, call, repositories);
        const usage = { questions: 1, tokens: spending.tokens };
        return { result: checkedResult(step, call.settings, came), usage };
      } catch (error) {
        if (error instanceof Stopped) return { later: tomorrow(at), reason: error.message };
        /* Why: Many tickets can come at once, and a question that never had its turn has not failed. */
        if (spending.waits && spending.tokens === 0)
          return { later: now() + limits.turnMs, reason: "Other questions keep the helper busy." };
        throw error;
      }
    },
  };
}
