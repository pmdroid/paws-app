import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { providerCliPath } from "../acp";
import { createCodexProvider } from "../agent-auth";
import { onTmpfs } from "../runner-execution";
import type { RunnerDaemonOptions } from "../runner-daemon";
import { RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS } from "../runner-protocol";
import { ISSUE_VM_CREDENTIALS } from "./sleep-check";

export const refreshAgentCredential: NonNullable<
  RunnerDaemonOptions["refreshAgentCredential"]
> = async (agent, files) => {
  if (agent === "codex") {
    const provider = createCodexProvider();
    const file = files.find((entry) => entry.path === ".codex/auth.json");
    if (!file) throw new Error("Codex sign-in file is missing.");
    const tokens = await provider.refresh({ ...provider.storedTokens([file]), expiresAt: 0 });
    return provider.credentialFiles(tokens);
  }

  if (!onTmpfs(ISSUE_VM_CREDENTIALS)) throw new Error("Claude refresh requires a tmpfs.");
  const home = mkdtempSync(join(ISSUE_VM_CREDENTIALS, "claude-refresh-"));
  const path = ".claude/.credentials.json";
  try {
    const file = files.find((entry) => entry.path === path);
    if (!file) throw new Error("Claude sign-in file is missing.");
    mkdirSync(join(home, ".claude"), { mode: 0o700 });
    writeFileSync(join(home, path), Buffer.from(file.data, "base64"), { mode: 0o600 });
    const child = Bun.spawn(
      [
        providerCliPath("claude"),
        "--print",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--strict-mcp-config",
        "--tools",
        "",
        "--model",
        "haiku",
        "--max-budget-usd",
        "0.01",
        "--",
        "Reply with OK.",
      ],
      {
        cwd: home,
        env: {
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          PATH: "/usr/bin:/bin",
          TMPDIR: home,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        timeout: RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
        killSignal: "SIGKILL",
      },
    );
    await child.exited;
    const data = await Bun.file(join(home, path)).slice(0, 196_609).arrayBuffer();
    if (data.byteLength > 196_608) throw new Error("Claude sign-in file is too large.");
    return files.map((entry) =>
      entry === file ? { path, data: Buffer.from(data).toString("base64") } : entry,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};
