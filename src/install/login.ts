import { agentCommandDeadline } from "../process";
import { minimalAgentEnv } from "../acp";
import { journalCaught } from "../journal";
import { agentRunner, type AgentCliLogin } from "../plugins";

export type LoginCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};

export type LoginCommandRunner = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<LoginCommandResult>;

export type LoginCheck = {
  cli: string;
  command: string;
  args: string[];
  loggedIn: boolean;
  exitCode: number | null;
  authMethod?: string;
  summary: string;
  credentialsRead: false;
};

const DEFAULT_TIMEOUT_MS = 15_000;

export async function checkDeveloperLogin(options: {
  cli: string;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  run?: LoginCommandRunner;
  timeoutMs?: number;
}): Promise<LoginCheck> {
  const login = agentRunner(options.cli)?.cliLogin;
  if (!login) throw new Error(`${options.cli} has no login check`);
  const spec = { command: options.executable ?? options.cli, args: login.args };
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run =
    options.run ??
    ((command, args, runEnv) => spawnLogin(command, args, loginEnv(login, runEnv), timeoutMs));
  let outcome: LoginCommandResult;
  try {
    outcome = await run(spec.command, spec.args, env);
  } catch (error) {
    if (isMissingExecutable(error)) {
      journalCaught(error, "login.checkDeveloperLogin.run", null, "prerequisite may be absent");
      return {
        cli: options.cli,
        command: spec.command,
        args: [...spec.args],
        loggedIn: false,
        exitCode: null,
        summary: `${options.cli} is not installed`,
        credentialsRead: false,
      };
    }
    throw error;
  }
  return interpretLogin(options.cli, login, spec, outcome);
}

function interpretLogin(
  cli: string,
  { methods }: AgentCliLogin,
  spec: Readonly<{ command: string; args: readonly string[] }>,
  outcome: LoginCommandResult,
): LoginCheck {
  const base = {
    cli,
    command: spec.command,
    args: [...spec.args],
    exitCode: outcome.exitCode,
    credentialsRead: false as const,
  };
  if (outcome.timedOut) {
    return {
      ...base,
      loggedIn: false,
      summary: `${spec.command} ${spec.args.join(" ")} timed out`,
    };
  }
  if (outcome.exitCode === 0) {
    const authMethod = authMethodFrom(outcome.stdout, methods);
    return {
      ...base,
      loggedIn: true,
      summary: `${cli} is logged in`,
      ...(authMethod ? { authMethod } : {}),
    };
  }
  return {
    ...base,
    loggedIn: false,
    summary: `${cli} is not logged in`,
  };
}

function authMethodFrom(stdout: string, methods: AgentCliLogin["methods"]): string | undefined {
  if (!Object.keys(methods).length) return undefined;
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") || trimmed.length > 8_000) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null || !("authMethod" in parsed))
      return undefined;
    const method = parsed.authMethod;
    if (typeof method !== "string" || !Object.hasOwn(methods, method)) return undefined;
    return method;
  } catch (caughtError1) {
    journalCaught(caughtError1, "login.authMethodFrom.parse", null);
    return undefined;
  }
}

function loginEnv(login: AgentCliLogin, env: NodeJS.ProcessEnv): Record<string, string> {
  const out = minimalAgentEnv(env);
  for (const key of login.variables) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return out;
}

async function spawnLogin(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<LoginCommandResult> {
  const child = Bun.spawn([command, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  let timedOut = false;
  const finish = agentCommandDeadline(child, timeoutMs, () => {
    timedOut = true;
  });
  try {
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    if (typeof stdoutStream === "number" || typeof stderrStream === "number") {
      child.kill();
      throw new Error("login status pipes were not captured");
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(stdoutStream).text(),
      new Response(stderrStream).text(),
      child.exited,
    ]);
    return {
      exitCode,
      stdout: stdout.slice(0, 64_000),
      stderr: stderr.slice(0, 4_000),
      timedOut,
    };
  } finally {
    await finish();
  }
}

function isMissingExecutable(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}
