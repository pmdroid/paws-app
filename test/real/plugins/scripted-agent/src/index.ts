import {
  definePlugin,
  lockedVersion,
  PLUGIN_API_VERSION,
  type AgentProvider,
} from "../../../../../src/plugins/api";
import { agent } from "./agent";
import lockfile from "./agent.lock" with { type: "text" };

const LONGEST_ARGUMENT = 256;
const UNPACK =
  "eval(new TextDecoder().decode(Bun.inflateSync(Buffer.from(process.argv.slice(1).join(''),'base64'))))";

/* Why: A runner installs an agent only from npm. So the program is Bun, a package that npm already
 * has, and the agent itself travels in the program's arguments.
 */
function programArguments(): string[] {
  const packed = Buffer.from(Bun.deflateSync(`(${agent.toString()})()`)).toString("base64");
  const parts = packed.match(new RegExp(`.{1,${LONGEST_ARGUMENT}}`, "g")) ?? [];
  return ["-e", UNPACK, ...parts];
}

const names = {
  "linux-x64": "@oven/bun-linux-x64",
  "linux-arm64": "@oven/bun-linux-aarch64",
};

export default function plugin(): AgentProvider {
  return {
    definition: definePlugin({
      kind: "agent-provider",
      name: "scripted",
      apiVersion: PLUGIN_API_VERSION,
      implementationVersion: "0.1.0",
      needs: [],
    }),
    label: "Scripted agent",
    runnerIntegrationId: "plugin",
    restoresSessions: false,
    // Why: A repository must name a reviewer, and Paws refuses an agent there that can't review.
    review: "session",
    program: {
      agent: "scripted",
      version: lockedVersion(lockfile, names["linux-x64"]),
      program: {
        package: names,
        command: "bin/bun",
        args: programArguments(),
        limitPhrases: [],
        restoresSessions: false,
      },
      lockfile,
    },
    inference: { usualProvider: "scripted-account", protocols: [] },
  };
}
