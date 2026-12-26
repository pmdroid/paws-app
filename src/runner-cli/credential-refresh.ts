import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  lstatSync,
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
  rotatingRunnerCredential,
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
  codex = () => createCodexProvider().signIns[0],
) {
  const selected = runnerCredentialProfile(agent);
  selected.validate(files);
  const { profile } = selected;
  if (profile.id === "opencode") throw new Error("Unsupported refresh profile");
  if (profile.id === "codex") {
    const file = files.find((entry) => entry.path === profile.stored);
    const previous = rotatingRunnerCredential(files);
    if (!file || previous?.agent !== profile.id) throw new Error("Invalid Codex device sign-in");
    let renewed;
    try {
      renewed = await codex().refresh({ files: [file], expiresAt: 0 });
    } catch {
      // Security: Provider and JSON errors can include the sign-in.
      throw new Error("Codex device sign-in refresh failed");
    }
    const result = [...renewed.files];
    selected.validate(result);
    const next = rotatingRunnerCredential(result);
    if (
      next?.agent !== profile.id ||
      (previous.deviceAccount !== null && next.deviceAccount !== previous.deviceAccount) ||
      !next.access ||
      next.access === previous.access ||
      next.issuedAt === null ||
      (previous.issuedAt !== null && next.issuedAt <= previous.issuedAt)
    )
      throw new Error("Codex device sign-in was not renewed");
    return result;
  }
  if (!onTmpfs(tmpfs)) throw new Error("Claude refresh requires a tmpfs.");
  const home = mkdtempSync(join(tmpfs, "paws-claude-refresh-"));
  const path = profile.stored;
  let directory: number | undefined;
  const name = path.slice(profile.directory.length + 1);
  const original = lstatSync(home);
  try {
    const file = files.find((entry) => entry.path === path);
    if (!file) throw new Error("Claude sign-in file is missing.");
    mkdirSync(join(home, profile.directory), { mode: 0o700 });
    directory = openSync(
      join(home, profile.directory),
      constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
    );
    const stored = `/proc/self/fd/${directory}/${name}`;
    writeFileSync(stored, Buffer.from(file.data, "base64"), { mode: 0o600, flag: "wx" });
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
    const current = lstatSync(home);
    if (current.dev !== original.dev || current.ino !== original.ino)
      throw new Error("Claude refresh home changed");
    const expected = fstatSync(directory);
    const actual = lstatSync(join(home, profile.directory));
    if (actual.dev !== expected.dev || actual.ino !== expected.ino)
      throw new Error("Claude refresh home changed");
    const data = readRenewal(stored);
    return files.map((entry) => (entry === file ? { path, data: data.toString("base64") } : entry));
  } finally {
    try {
      if (directory !== undefined) {
        try {
          rmSync(`/proc/self/fd/${directory}/${name}`, { force: true });
        } finally {
          closeSync(directory);
        }
      }
    } finally {
      const left = lstatSync(home, { throwIfNoEntry: false });
      if (left?.isSymbolicLink()) rmSync(home, { force: true });
      else if (left?.dev === original.dev && left.ino === original.ino)
        rmSync(home, { recursive: true, force: true });
    }
  }
}

// Security: Only read through the original private directory held across the CLI invocation.
function readRenewal(stored: string) {
  const file = openSync(stored, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
}
