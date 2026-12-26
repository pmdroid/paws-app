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
