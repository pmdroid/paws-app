import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const integrity = `sha512-${"D".repeat(86)}==`;
export function packaged(agent: string, args: readonly string[] = []) {
  const version = "1.0.0";
  return {
    id: "program-1",
    agent,
    version,
    integrity,
    nativeVersion: null,
    packages: [{ name: "@acme/acp", version, integrity }],
    program: {
      package: "@acme/acp",
      command: "dist/acp.js",
      args: [...args],
      limitPhrases: [],
      restoresSessions: false,
    },
    implementation: {
      kind: "package" as const,
      package: `@pmdroid/paws-plugin-${agent}`,
      version,
      sha256: "a".repeat(64),
    },
  };
}

export function withReview(target: ReturnType<typeof packaged>) {
  const { version } = target;
  const name = "@acme/review";
  return {
    ...target,
    review: {
      "linux-x64": tool(name, version),
      "linux-arm64": tool(name, version),
    },
  };
}

function tool(name: string, version: string) {
  return {
    version,
    integrity,
    packages: [{ name, version, integrity }],
    program: { package: name, command: "bin/review" },
  };
}

export function launchOf(
  target: ReturnType<typeof packaged> & { program: { sessionVersions?: string[] } },
) {
  return {
    providerId: target.agent,
    implementationVersion: target.version,
    implementation: target.implementation,
    runnerIntegrationId: "plugin" as const,
    program: target,
    settingsSnapshotId: "a".repeat(64),
  };
}

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
// Why: The same folders and receipt that the runner's installer writes, with the fake agent as adapter.
export function installPackage(root: string, target: ReturnType<typeof packaged>, review?: string) {
  const { agent, id, version } = target;
  const folder = join(root, "opt/plugin-agents", agent);
  const source = "#!/usr/bin/env node\n";
  mkdirSync(join(folder, version), { recursive: true });
  mkdirSync(join(root, "opt/plugin-bin"), { recursive: true });
  writeFileSync(join(folder, version, "acp.js"), source);
  symlinkSync("acp.js", join(folder, version, ".paws-program"));
  symlinkSync(version, join(folder, "current"));
  writeFileSync(
    join(root, "opt/plugin-bin", agent),
    `#!/bin/sh\nexec ${process.execPath} ${fakeAgent} ${root}/trace.json ${root}/script.json\n`,
    { mode: 0o755 },
  );
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");
  if (review) {
    const launcher = join(root, "opt/plugin-review-bin", agent);
    mkdirSync(join(root, "opt/plugin-review-bin"));
    writeFileSync(launcher, review, { mode: 0o755 });
    writeFileSync(join(folder, version, "review"), review, { mode: 0o755 });
    symlinkSync("review", join(folder, version, ".paws-review"));
  }
  const start = {
    adapter: sum(source),
    ...(review ? { review: sum(review) } : {}),
  };
  const request = { id, version, status: "installed", start };
  writeFileSync(
    join(root, "status.json"),
    JSON.stringify({ format: 1, agents: { [agent]: { request } } }),
  );
}
