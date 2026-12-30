import { assetPath, compiled } from "../assets";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentRunner } from "../plugins";

export type AgentRole = "implementer" | "reviewer";

export interface AdapterCommand {
  command: string;
  args: string[];
}

const AUTO_APPROVE = new Set(["--always-approve", "--yolo"]);

export function pawsPackageRoot(start: string = import.meta.dir): string {
  if (compiled()) return assetPath(".");
  let dir = start;
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      if (isPawsPackage(parsed)) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`paws package root was not found from ${start}`);
}

export const RUNNER_BASE = "/opt/paws-runner";

function installedLauncher(root: string, folder: string, agent: string, base: string) {
  return root.startsWith(`${base}/releases/`) || root === `${base}/current`
    ? join(base, folder, agent)
    : null;
}

export function providerCliPath(
  cli: string,
  root: string = pawsPackageRoot(),
  runnerBase: string = RUNNER_BASE,
): string {
  return installedLauncher(root, "plugin-review-bin", cli, runnerBase) ?? cli;
}

/* Invariant: A runner starts only the programs that root installed from the plugins. Elsewhere, an agent's program resolves to an absolute `node_modules/.bin` path that Paws itself no longer fills, never to PATH, unless its plugin allows that or names a variable for it. */
export function resolveAdapter(
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
  root: string = pawsPackageRoot(),
  runnerBase: string = RUNNER_BASE,
): AdapterCommand {
  const side = agentRunner(agent);
  if (!side) throw new Error(`Paws has no program for the agent ${agent}`);
  const { bin, path, variable } = side.program;
  const [command, ...configured] = (variable && env[variable]?.trim().split(/\s+/)) || [];
  if (command) return { command, args: configured };
  const args = [...side.access.args];
  rejectAutoApprove(args);
  const launcher = installedLauncher(root, "plugin-bin", agent, runnerBase);
  return { command: launcher ?? (path ? bin : join(root, "node_modules", ".bin", bin)), args };
}

export function rejectAutoApprove(args: readonly string[]): void {
  for (const arg of args) {
    const name = arg.startsWith("--") ? (arg.split("=")[0] ?? arg) : arg;
    if (AUTO_APPROVE.has(name)) {
      throw new Error("refusing to spawn an agent with --always-approve or --yolo");
    }
  }
}

function isPawsPackage(value: unknown): boolean {
  return isRecord(value) && value.name === "paws";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
