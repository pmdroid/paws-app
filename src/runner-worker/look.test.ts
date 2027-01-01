import { expect, test } from "bun:test";
import { LOOK_COMMANDS, redactAgentText } from "../runner-protocol";
import { lookTurn } from "./look";

const TOKEN = `ghp_${"a1B2".repeat(9)}`;

async function commandsOf(command: string) {
  const look = {
    ...{ repository: "acme/app", commit: "a".repeat(40), minutes: 5 },
    answer: { type: "object", properties: {} },
  };
  const turn = lookTurn(look, () => {}, redactAgentText);
  turn.see({
    type: "session_update",
    update: {
      ...{ sessionUpdate: "tool_call", toolCallId: "1", kind: "execute", title: "Run" },
      rawInput: { command },
    },
  } as Parameters<typeof turn.see>[0]);
  await turn.tools.call("answer", {});
  return turn.result()!.commands[0]!;
}
const long = (end: string, left: number) => "x".repeat(LOOK_COMMANDS.length - left) + end;

test("a secret where a long command is cut doesn't stay in part", async () => {
  expect(await commandsOf(long(` ${TOKEN}`, 20))).not.toContain("ghp_");
});

test("a command that gets longer without its secret still fits", async () => {
  expect(await commandsOf(long(" TOKEN=a", 8))).toHaveLength(LOOK_COMMANDS.length);
  expect(await commandsOf(long(" TOKEN=abcdefgh and more", 12))).toHaveLength(LOOK_COMMANDS.length);
});
