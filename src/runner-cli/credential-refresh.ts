import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { providerCliPath } from "../acp";
import { createCodexProvider } from "../plugins";
import { onTmpfs, runnerCredentialProfile } from "../runner-execution";
import {
  RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";

export async function refreshAgentCredential(
  tmpfs: string,
  agent: "claude" | "codex",
  files: RunnerAgentCredentialFiles,
  spawn: (
    argv: string[],
    options: Bun.Spawn.SpawnOptions<"ignore", "ignore", "ignore">,
  ) => { exited: Promise<number> } = Bun.spawn,
) {
  const selected = runnerCredentialProfile(agent);
  selected.validate(files);
  if (agent === "codex") {
    const [provider] = createCodexProvider().signIns;
    const file = files.find((entry) => entry.path === ".codex/auth.json");
    if (!file) throw new Error("Codex sign-in file is missing.");
    return [...(await provider.refresh({ files: [file], expiresAt: 0 })).files];
  }

  const { profile } = selected;
  if (!profile) throw new Error("Unsupported refresh profile");
  if (!onTmpfs(tmpfs)) throw new Error("Claude refresh requires a tmpfs.");
  const home = mkdtempSync(join(tmpfs, "paws-claude-refresh-"));
  const path = profile.stored;
  try {
    const file = files.find((entry) => entry.path === path);
    if (!file) throw new Error("Claude sign-in file is missing.");
    mkdirSync(join(home, profile.directory), { mode: 0o700 });
    writeFileSync(join(home, path), Buffer.from(file.data, "base64"), { mode: 0o600 });
    const child = spawn(
      [
        providerCliPath(profile.id),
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
          CLAUDE_CONFIG_DIR: join(home, profile.directory),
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
    const data = readRenewal(home, profile.directory, path);
    return files.map((entry) => (entry === file ? { path, data: data.toString("base64") } : entry));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// Security: A replacement file must still belong to this refresh's private directory.
function readRenewal(home: string, directory: string, path: string) {
  const folder = openSync(
    join(home, directory),
    constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
  );
  try {
    const file = openSync(
      `/proc/self/fd/${folder}/${path.slice(directory.length + 1)}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = fstatSync(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 196608)
        throw new Error("Unsafe Claude sign-in file");
      const contents = Buffer.alloc(196609);
      const size = readSync(file, contents);
      if (size !== info.size || !size) throw new Error("Incomplete Claude sign-in file");
      return contents.subarray(0, size);
    } finally {
      closeSync(file);
    }
  } finally {
    closeSync(folder);
  }
}
