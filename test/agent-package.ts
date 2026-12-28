import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentListText, agentTarget, type RunnerPluginAgentTarget } from "../src/runner-protocol";

export const INTEGRITY = `sha512-${"D".repeat(86)}==`;

/* Why: The text that `bun install --lockfile-only` writes for a package that depends on the first name. */
export function agentLockfile(packages: Readonly<Record<string, string>>): string {
  const [first] = Object.entries(packages);
  return JSON.stringify({
    lockfileVersion: 1,
    workspaces: { "": { name: "agent", dependencies: first && { [first[0]]: first[1] } } },
    packages: Object.fromEntries(
      Object.entries(packages).map(([name, version]) => [
        name,
        [`${name}@${version}`, "", {}, INTEGRITY],
      ]),
    ),
  });
}

/* Invariant: What an agent plugin declares as its `program`, for a package from npm that does not exist. */
export function declaredProgram(agent: string, version = "1.0.0", restoresSessions = false) {
  return {
    agent,
    version,
    program: {
      package: "@acme/acp",
      command: "dist/acp.js",
      args: [] as string[],
      limitPhrases: [] as string[],
      restoresSessions,
    },
    lockfile: agentLockfile({ "@acme/acp": version, "@acme/review": version }),
  };
}

export function packaged(agent: string, args: readonly string[] = []) {
  const { program, ...rest } = declaredProgram(agent);
  return agentTarget({ ...rest, program: { ...program, args } });
}

export function withReview({ id: _id, ...declared }: RunnerPluginAgentTarget) {
  return agentTarget({
    ...declared,
    review: { package: "@acme/review", command: "bin/review" },
  });
}

export function launchOf(target: RunnerPluginAgentTarget) {
  return {
    providerId: target.agent,
    implementationVersion: target.version,
    runnerIntegrationId: "plugin" as const,
    settingsSnapshotId: "a".repeat(64),
  };
}

const sum = (text: string) => createHash("sha256").update(text).digest("hex");

/* Why: The same folder, launchers and status that the runner's installer writes. */
export function writeInstalledAgent(
  base: string,
  target: RunnerPluginAgentTarget,
  launcher: string,
  review?: string,
) {
  const { agent, id, version } = target;
  const folder = join(base, "plugin-agents", agent);
  const source = "#!/usr/bin/env node\n";
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(base, "plugin-bin"), { recursive: true });
  writeFileSync(join(folder, ".paws-agent.json"), JSON.stringify(target));
  writeFileSync(join(folder, "acp.js"), source);
  symlinkSync("acp.js", join(folder, ".paws-program"));
  writeFileSync(join(base, "plugin-bin", agent), launcher, { mode: 0o755 });
  if (review !== undefined) {
    mkdirSync(join(base, "plugin-review-bin"), { recursive: true });
    writeFileSync(join(base, "plugin-review-bin", agent), review, { mode: 0o755 });
    writeFileSync(join(folder, "review"), review, { mode: 0o755 });
    symlinkSync("review", join(folder, ".paws-review"));
  }
  const start = { program: sum(source), ...(review === undefined ? {} : { review: sum(review) }) };
  return { id, version, status: "installed" as const, start };
}

export function writeAgentStatus(file: string, agents: Record<string, object>, error?: string) {
  writeFileSync(file, JSON.stringify({ format: 1, ...(error ? { error } : {}), agents }));
}

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
export function installPackage(root: string, target: RunnerPluginAgentTarget, review?: string) {
  const launcher = `#!/bin/sh\nexec ${process.execPath} ${fakeAgent} ${root}/trace.json ${root}/script.json\n`;
  writeAgentStatus(join(root, "status.json"), {
    [target.agent]: writeInstalledAgent(join(root, "opt"), target, launcher, review),
  });
}

export const listText = (...targets: RunnerPluginAgentTarget[]) => agentListText(targets);
