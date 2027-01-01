import { z } from "zod";
import type { AcpEvent, HostTools } from "../acp";
import {
  HostToolArgumentsSchema,
  LOOK_COMMANDS,
  type RunnerLook,
  type RunnerLookResult,
} from "../runner-protocol";

const TOOL = "answer";
const SHELL = /^(?:.*\/)?(?:ba|z|da)?sh$/;

function commandOf(rawInput: unknown): string | undefined {
  const { command } = (rawInput ?? {}) as { command?: unknown };
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((part) => typeof part === "string"))
    return undefined;
  const [program = "", flag = "", script] = command;
  return script !== undefined && SHELL.test(program) && /^-l?c$/.test(flag)
    ? script
    : command.join(" ");
}

/* Invariant: Holds the one answer of the agent, and what the runner itself saw it run. */
export function lookTurn(look: RunnerLook, answered: () => void, redact: (text: string) => string) {
  const form = z.fromJSONSchema(look.answer as Parameters<typeof z.fromJSONSchema>[0]);
  const executing = new Set<string>();
  const commands = new Map<string, string>();
  let answer: RunnerLookResult["answer"] | undefined;
  const clean = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value, (_key, one: unknown) => (typeof one === "string" ? redact(one) : one)),
    ) as T;
  // Security: Half a secret at the cut would no longer be found, and the text can get longer without it.
  const cut = (command: string) => redact(command).slice(0, LOOK_COMMANDS.length);

  const tools: HostTools = {
    definitions: [
      {
        name: TOOL,
        description:
          "Hands your answer over and ends the turn. Call it once, when you know enough. Paws refuses an answer that doesn't fit the form, and says why.",
        inputSchema: look.answer,
      },
    ],
    async call(_name, given) {
      if (answer) return { text: "Paws already has your answer.", isError: true };
      const args = clean(given);
      const small = HostToolArgumentsSchema.safeParse(args);
      const fits = form.safeParse(args);
      const problem = small.error ?? fits.error;
      if (problem)
        return {
          text: `The answer doesn't fit its form. ${z.prettifyError(problem)}`,
          isError: true,
        };
      answer = small.data;
      answered();
      return { text: "Paws has your answer. End your turn now." };
    },
  };

  return {
    tools,
    see(event: AcpEvent): void {
      if (event.type !== "session_update") return;
      const { update } = event;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
        return;
      const { toolCallId: id, kind, title, rawInput } = update;
      if (kind === "execute") executing.add(id);
      if (!executing.has(id)) return;
      const command = commandOf(rawInput) ?? (commands.has(id) ? undefined : title);
      const kept = command && cut(command.trim());
      if (kept) commands.set(id, kept);
      if (commands.size > LOOK_COMMANDS.most) commands.delete(commands.keys().next().value!);
    },
    result(): RunnerLookResult | undefined {
      return (
        answer && {
          answer: clean(answer),
          commands: [...commands.values()].map(cut),
          commit: look.commit,
        }
      );
    },
  };
}
