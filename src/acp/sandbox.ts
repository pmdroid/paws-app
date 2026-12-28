import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statfsSync,
  writeSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProfile } from "../config";
import { agentAccessProfile } from "./access-profiles";

const OPENCODE_CREDENTIAL = ".paws/opencode-credential.json";
const GOOGLE_AI_PLAN_CREDENTIAL = ".paws/opencode-google-ai-plan.json";
const OPENCODE_TURN = fileURLToPath(new URL("./opencode-turn.ts", import.meta.url));

const runtimeDirectory = () => `/run/user/${process.getuid!()}`;

function plainDirectory(root: string, relative: string): string {
  let path = realpathSync(root);
  for (const part of relative.split("/").filter(Boolean)) {
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) mkdirSync(path, { mode: 0o700 });
    else if (!info.isDirectory()) throw new Error("A sandbox path is not a plain directory");
  }
  if (!/^\/[A-Za-z0-9._/@+-]*$/.test(path)) throw new Error("Unsafe sandbox path");
  return path;
}

async function controlUnit(args: string[]) {
  const child = Bun.spawn(["/usr/bin/systemctl", "--user", ...args], {
    env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: runtimeDirectory() },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 30_000,
  });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { code, output };
}

export function sandboxedLaunch(input: {
  agent: AgentProfile["agent"];
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  scratch: string;
  home: string;
  writable?: string;
  openCodeHome?: string;
  codexTurnHome?: string;
}) {
  const access = agentAccessProfile(input.agent);
  if (!access) throw new Error(`${input.agent} can't run in a sandboxed helper turn`);
  const scratch = plainDirectory(input.scratch, "");
  const writable = input.writable ? [plainDirectory(input.cwd, input.writable)] : [];
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(input.env).filter(([key]) => key !== "DOCKER_HOST" && key !== "OPENCODE_DB"),
  );
  // Security: The service manager launches the helper outside the wrapper's process group.
  if (process.env.PAWS_RUNNER_EXECUTION_TAG)
    env.PAWS_RUNNER_EXECUTION_TAG = process.env.PAWS_RUNNER_EXECUTION_TAG;
  else delete env.PAWS_RUNNER_EXECUTION_TAG;
  const unit = `paws-helper-${randomUUID()}.service`;
  const properties = [
    "ProtectSystem=strict",
    "ProtectHome=read-only",
    "PrivateTmp=yes",
    "TemporaryFileSystem=/dev/shm:mode=1777",
    "NoNewPrivileges=yes",
    "PrivateUsers=yes",
    "RestrictAddressFamilies=AF_INET AF_INET6",
    // Security: The helper runs as the runner's user, so hide the runner's token and sign-ins.
    "InaccessiblePaths=/run/user -/run/paws-agent-docker -/run/dbus -/var/lib/paws-runner -/run/paws-runner/credentials",
    "RuntimeMaxSec=900",
    `ReadWritePaths=${[scratch, ...writable].join(" ")}`,
  ];
  let command = [input.command, ...input.args];
  let cwd = input.cwd;
  if (access.sessions === null && input.openCodeHome) {
    const data = plainDirectory(input.openCodeHome, "");
    properties.push(`ReadWritePaths=${data}`);
    env.OPENCODE_DB = join(data, ".local/share/opencode/opencode.db");
  } else if (access.sessions === null) {
    const data = plainDirectory(scratch, "opencode");
    plainDirectory(input.home, ".config/opencode");
    properties.push(`TemporaryFileSystem=${data}:mode=0700`);
    Object.assign(env, {
      XDG_DATA_HOME: join(data, "share"),
      XDG_STATE_HOME: join(data, "state"),
      XDG_CACHE_HOME: join(data, "cache"),
      OPENCODE_DB: join(data, "share", "opencode", "opencode.db"),
    });
    command = [
      process.execPath,
      "--no-env-file",
      "--config=/dev/null",
      OPENCODE_TURN,
      existsSync(join(input.home, GOOGLE_AI_PLAN_CREDENTIAL))
        ? join(input.home, GOOGLE_AI_PLAN_CREDENTIAL)
        : join(input.home, OPENCODE_CREDENTIAL),
      env.OPENCODE_DB!,
      input.cwd,
      ...command,
    ];
    cwd = scratch;
  } else {
    const sessions = plainDirectory(input.home, access.sessions);
    properties.push(`BindPaths=${plainDirectory(scratch, "sessions")}:${sessions}`);
  }
  let marker: string | undefined;
  if (input.codexTurnHome) {
    const data = plainDirectory(input.codexTurnHome, "");
    const root = dirname(data);
    const parent = dirname(root);
    const prefix = ".paws-codex-" + createHash("sha256").update(input.home).digest("hex") + "-";
    if (
      input.agent !== "codex" ||
      data !== input.codexTurnHome ||
      data !== env.CODEX_HOME ||
      Number(statfsSync(data).type) !== 0x01021994 ||
      basename(data) !== ".codex" ||
      (parent !== input.home && parent !== "/dev/shm") ||
      !basename(root).startsWith(prefix) ||
      !/^([0-7][0-9A-HJKMNP-TV-Z]{25})$/.test(basename(root).slice(prefix.length))
    )
      throw new Error("Invalid Codex turn directory");
    for (const folder of [root, data]) {
      const info = lstatSync(folder);
      if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
        throw new Error("Unsafe Codex turn directory");
    }
    marker = join(root, ".helper-unit");
    writeFileSync(marker, unit, { mode: 0o600, flag: "wx" });
    if (parent === "/dev/shm") properties.push("BindPaths=" + data);
    properties.push("ReadWritePaths=" + data);
  }
  const launchEnv: Record<string, string> = { ...env, XDG_RUNTIME_DIR: runtimeDirectory() };
  return {
    command: "/usr/bin/systemd-run",
    args: [
      ...["--user", "--quiet", "--pipe", "--wait", "--collect", "--service-type=exec"],
      `--unit=${unit}`,
      `--working-directory=${cwd}`,
      ...properties.flatMap((property) => ["-p", property]),
      ...Object.keys(env).map((key) => `--setenv=${key}`),
      "--",
      ...command,
    ],
    env: launchEnv,
    async cleanup(control = controlUnit, wrapperExited = true) {
      try {
        if ((await control(["stop", unit])).code !== 0) {
          // Why: --collect can unload a completed service before stop reaches the user manager.
          const remaining = await control([
            "list-units",
            "--all",
            "--plain",
            "--no-legend",
            "--no-pager",
            unit,
          ]);
          if (remaining.code !== 0 || remaining.output.trim() !== "") return false;
        }
        if (!wrapperExited) return false;
        if (marker) unlinkSync(marker);
        return true;
      } catch (error) {
        journalCaught(
          error,
          "sandbox.cleanup.stop",
          null,
          "helper shutdown could not be confirmed",
        );
        return false;
      }
    },
  };
}

export function writeSandboxed(
  params: { path: string; content: string },
  worktree: string,
  writable: string | undefined,
): Record<string, never> {
  const name = basename(params.path);
  if (
    !writable ||
    !isAbsolute(params.path) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) ||
    ![join(worktree, writable), join(realpathSync(worktree), writable)].includes(
      dirname(resolve(params.path)),
    )
  )
    throw new Error(`This agent session may write only under ${writable ?? "nothing"}`);
  const file = openSync(
    join(plainDirectory(worktree, writable), name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    if (!fstatSync(file).isFile()) throw new Error("A sandbox path is not a plain file");
    ftruncateSync(file, 0);
    writeSync(file, params.content);
  } finally {
    closeSync(file);
  }
  return {};
}
