import { join } from "node:path";
import scriptedPlugin from "./plugins/scripted-agent/src";
import { until, type Wait } from "./steps";
import type { VmAccount } from "./vm-account";

const LAUNCHER = "/opt/paws-runner/plugin-bin/scripted";
const plugins = ["scripted-account", "scripted-agent"].map((name) =>
  join(import.meta.dir, "plugins", name),
);

export const scriptedProgram = () => scriptedPlugin().program!.program;

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/* Why: The same start as a runner's, with the arguments that the plugin declares. */
export function helloCommand(launcher = LAUNCHER) {
  const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } };
  const args = scriptedProgram().args.map(quoted).join(" ");
  return `printf '%s\\n' ${quoted(JSON.stringify(hello))} | timeout 20 ${quoted(launcher)} ${args}`;
}

/* Why: The agent without a model, and the stand-in account that Paws needs before it starts one. */
export function scriptedAgent(account: Pick<VmAccount, "run">) {
  return {
    plugins,
    async answers(vmId: string, wait?: Wait) {
      await until(
        "The scripted agent's answer",
        () =>
          account.run(vmId, helloCommand()).then(
            (text) => text.includes('"protocolVersion":1'),
            // Why: The runner installs agents after it is ready, so the program may not be there yet.
            () => false,
          ),
        { withinMs: 5 * 60_000, everyMs: 5_000, wait },
      );
    },
  };
}
