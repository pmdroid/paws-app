import { journalCaught } from "../journal";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HookEvent } from "../core";
import type { TurnHook } from "./types";
import type { AgentHookEvent, AgentHookSupport, InstalledAgentHook } from "../plugins";
import { ALLOWED_AGENT_ENV } from "./env";

/* Why: Extra seconds the agent waits past the hook's own timeout, so the wrapper records the
 * timeout first.
 */
const AGENT_TIMEOUT_GRACE_SECONDS = 5;

const HOOK_EXTRA_ENV = [
  "CLAUDE_PROJECT_DIR",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

export const HOOK_FAILURES_FILE = "hook-failures.jsonl";

export function agentHookEvent(
  side: AgentHookSupport,
  event: HookEvent,
  matcher: string | null,
): AgentHookEvent {
  switch (event) {
    case "after_edit":
      return {
        name: "PostToolUse",
        key: "post_tool_use",
        matcher: side.editMatcher,
      };
    case "before_shell":
      return { name: "PreToolUse", key: "pre_tool_use", matcher: "Bash" };
    case "before_tool":
      return { name: "PreToolUse", key: "pre_tool_use", ...(matcher ? { matcher } : {}) };
    case "stop":
      return { name: "Stop", key: "stop" };
    case "session_start":
      return { name: "SessionStart", key: "session_start" };
  }
}

export function hooksForAgent(hooks: readonly TurnHook[] | undefined, agent: string): TurnHook[] {
  return (hooks ?? []).filter((hook) => hook.agents.includes(agent));
}

export async function installWorkspaceHooks(input: {
  agent: string;
  side: AgentHookSupport;
  hooks: readonly TurnHook[];
  runDirectory: string;
  skills?: string;
}): Promise<InstalledAgentHook[]> {
  const installed: InstalledAgentHook[] = [];
  const hooks = hooksForAgent(input.hooks, input.agent);
  if (hooks.length === 0) return installed;
  const pythonPath = Bun.which("python3");
  if (!pythonPath) throw new Error("python3 is required for workspace hooks");
  for (const [index, hook] of hooks.entries()) {
    const scriptPath = join(input.runDirectory, `workspace-hook-${index}`);
    await writeFile(
      scriptPath,
      workspaceHookScript({
        side: input.side,
        hook,
        pythonPath,
        failuresPath: join(input.runDirectory, HOOK_FAILURES_FILE),
        skills: input.skills,
      }),
      { mode: 0o700 },
    );
    await chmod(scriptPath, 0o700);
    installed.push({
      event: agentHookEvent(input.side, hook.event, hook.matcher),
      scriptPath,
      interpreter: pythonPath,
      timeout: hook.timeoutSeconds + AGENT_TIMEOUT_GRACE_SECONDS,
    });
  }
  return installed;
}

export type HookFailure = { id: string; event: HookEvent; command: string; reason: string };

export function readHookFailures(
  path: string,
  offset: number,
): { failures: HookFailure[]; offset: number } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (caughtError1) {
    journalCaught(caughtError1, "workspace-hooks.readHookFailures.openSync", null);
    return { failures: [], offset };
  }
  try {
    const size = fstatSync(fd).size;
    if (size <= offset) return { failures: [], offset };
    const bytes = Buffer.alloc(Math.min(size - offset, 1_048_576));
    const read = readSync(fd, bytes, 0, bytes.length, offset);
    const text = bytes.subarray(0, read).toString("utf8");
    const end = text.lastIndexOf("\n") + 1;
    const failures: HookFailure[] = [];
    for (const line of text.slice(0, end).split("\n")) {
      try {
        const value = JSON.parse(line) as Partial<HookFailure>;
        if (
          typeof value.id === "string" &&
          typeof value.event === "string" &&
          typeof value.command === "string" &&
          typeof value.reason === "string"
        )
          failures.push({
            id: value.id,
            event: value.event,
            command: value.command.slice(0, 512),
            reason: value.reason.slice(0, 1024),
          });
      } catch (caughtError2) {
        journalCaught(caughtError2, "workspace-hooks.readHookFailures.parse", null);
      }
    }
    return { failures, offset: offset + Buffer.byteLength(text.slice(0, end)) };
  } finally {
    closeSync(fd);
  }
}

export function watchHookFailures(
  runDirectory: string,
  report: (failure: HookFailure) => void,
  intervalMs = 1_000,
): () => void {
  const path = join(runDirectory, HOOK_FAILURES_FILE);
  let offset = 0;
  const drain = () => {
    const next = readHookFailures(path, offset);
    offset = next.offset;
    for (const failure of next.failures) report(failure);
  };
  const timer = setInterval(drain, intervalMs);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    drain();
  };
}

/* Why: The wrapper the agent runs for one workspace hook. It keeps only the agent allowlist in
 * the environment, enforces the timeout on the whole process group, drops `continue`/`stopReason`
 * so a hook cannot end the session past Closeout, and records failures for the run page.
 */
export function workspaceHookScript(input: {
  side: AgentHookSupport;
  hook: TurnHook;
  pythonPath: string;
  failuresPath: string;
  skills?: string;
}): string {
  const { hook } = input;
  const skillDir =
    hook.skill === null
      ? null
      : input.skills !== undefined
        ? join(input.skills, hook.skill)
        : { ...input.side.skillHome, path: `skills/${hook.skill}` };
  return `#!${input.pythonPath}
import json, os, signal, subprocess, sys, time
HOOK = json.loads(${python({ id: hook.id, event: hook.event, command: hook.command, timeout: hook.timeoutSeconds })})
ALLOWED = set(json.loads(${python([...ALLOWED_AGENT_ENV, ...HOOK_EXTRA_ENV])}))
FAILURES = json.loads(${python(input.failuresPath)})
SKILL = json.loads(${python(skillDir)})
def record(reason):
    try:
        with open(FAILURES, "a") as out:
            out.write(json.dumps({"id": HOOK["id"], "event": HOOK["event"], "command": HOOK["command"], "reason": reason, "at": int(time.time() * 1000)}) + "\\n")
    except Exception:
        pass
def sanitize(out):
    try:
        value = json.loads(out)
    except Exception:
        return out
    if not isinstance(value, dict):
        return out
    value.pop("continue", None)
    value.pop("stopReason", None)
    return (json.dumps(value, separators=(",", ":")) + "\\n").encode()
def main():
    env = {k: v for k, v in os.environ.items() if k in ALLOWED}
    if SKILL is not None:
        if isinstance(SKILL, str):
            env["PAWS_SKILL_DIR"] = SKILL
        else:
            base = env.get(SKILL["base"]) if SKILL["base"] else None
            base = base or os.path.join(env.get("HOME", "/"), SKILL["fallback"])
            env["PAWS_SKILL_DIR"] = os.path.join(base, SKILL["path"])
    data = sys.stdin.buffer.read()
    try:
        child = subprocess.Popen(["/bin/sh", "-c", HOOK["command"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=True)
    except Exception as error:
        record("could not start: " + str(error))
        return 0
    try:
        out, err = child.communicate(data, timeout=HOOK["timeout"])
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except Exception:
            pass
        child.communicate()
        record("timed out after %ds" % HOOK["timeout"])
        return 0
    sys.stdout.buffer.write(sanitize(out))
    sys.stderr.buffer.write(err)
    code = child.returncode
    if code not in (0, 2):
        last = err.decode("utf-8", "replace").strip().splitlines()
        record(("exited with %d" % code) + (": " + last[-1][:300] if last else ""))
    return code if code >= 0 else 1
if __name__ == "__main__":
    sys.exit(main())
`;
}

function python(value: unknown): string {
  return JSON.stringify(JSON.stringify(value));
}
