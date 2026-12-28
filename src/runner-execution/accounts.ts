import { isDeepStrictEqual } from "node:util";
import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  externalProvider,
  accessCredentialExpiry,
  RUNNER_AGENT_CREDENTIAL_FILES,
  PROVIDER_ACCESS_FILE,
  providerAccess,
  type ProviderAccessPolicy,
  RUNNER_CODING_AGENTS,
  ProviderCapabilitySchema,
  sameProvider,
  type ProviderCapability,
  type RunnerAccountCapability,
  RunnerAccountSchema,
  runnerAccountAgentUnsupported,
  runnerCommandAccount,
  rotatingRunnerCredential,
  type RunnerCommand,
  type RunnerAccount,
  type RunnerAgentCredentialFiles,
  type RunnerAgentCredentialStore,
  type RunnerCodingAgent,
} from "../runner-protocol";
import { claudeCredentials, runnerCredentialProfile } from "./credential-profiles";
import { ExecutionIdSchema } from "./jobs";
import { listExecutionProcesses, startTime } from "./processes";

export const RUNNER_ACCOUNT_HOMES = ".paws-accounts";
export const OPENCODE_EXECUTION_PREFIX = ".opencode-";
const MANIFEST = "account.json";
const ACTIVE = ".paws-active";
const PUBLISHING = ".paws-publishing";
const ADMISSION_MS = 60_000;
export const ISSUE_VM_MARKER = "/etc/paws-runner/issue-vm";
const CACHES = ".paws-account-caches";
const STATE = ".paws-account-state";
const DISK_FOLDERS = [
  ".claude/projects",
  ".claude/todos",
  ".claude/shell-snapshots",
  ".codex/sessions",
  ".codex/log",
] as const;
const RETURNED = ".paws-returned";
const RETURN_LIMIT = 2_097_152;
const TMPFS_MAGIC = 0x01021994;

const HOME_FOLDERS = [
  ".claude",
  ".codex",
  ".codex/sessions",
  ".grok",
  ".config",
  ".local",
  ".local/share",
  ".local/state",
  ".cache",
] as const;

const ManifestSchema = z.strictObject({
  bindingId: RunnerAccountSchema.shape.bindingId,
  accountId: RunnerAccountSchema.shape.accountId,
  agent: z.enum(RUNNER_CODING_AGENTS),
  provider: ProviderCapabilitySchema.optional(),
});
const ScopeSchema = z.string().regex(/^[a-f0-9]{16}$/);
const PidSchema = z.number().int().min(2);
const BornSchema = z.string().min(1).max(64);
const LockSchema = z.strictObject({ pid: PidSchema, born: BornSchema });
const HoldSchema = z.union([
  z.strictObject({ scope: ScopeSchema, pid: PidSchema, born: BornSchema }),
  z.strictObject({ scope: ScopeSchema }),
  z
    .strictObject({ scope: ScopeSchema, receipt: z.string().min(1).max(4096) })
    .transform((hold) => ({
      scope: hold.scope,
    })),
]);
type Hold = { scope: string; pid?: number; born?: string };

export class RunnerAccountHomeError extends Error {
  override readonly name = "RunnerAccountHomeError";
}

// Security: Only the local worker resolves an integration. The credential relay must never treat a provider as its underlying agent.
function providerHomeAgent(provider: ProviderCapability): RunnerCodingAgent {
  return provider.providerId === claudeCredentials.id ? claudeCredentials.id : "codex";
}
export function executionAccount(command: RunnerCommand) {
  const provider = externalProvider(command);
  if (provider && command.type === "run" && command.account)
    return { account: command.account, agent: providerHomeAgent(provider) };
  return runnerCommandAccount(command);
}

export function runnerAccountHome(agentHome: string, account: RunnerAccount): string {
  return join(agentHome, RUNNER_ACCOUNT_HOMES, RunnerAccountSchema.parse(account).bindingId);
}

export function openRunnerAccountHome(
  agentHome: string,
  account: RunnerAccount,
  agent: RunnerCodingAgent,
  options: {
    provider?: ProviderCapability;
    signIn?: boolean;
    folders?: boolean;
  } = {},
): string {
  const { accountId, bindingId } = RunnerAccountSchema.parse(account);
  const unsupported = runnerAccountAgentUnsupported(agent);
  if (unsupported) throw new RunnerAccountHomeError(unsupported);
  if (!isAbsolute(agentHome)) throw new RunnerAccountHomeError("Runner agent home is invalid");
  privateDirectory(agentHome, false);
  const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
  privateDirectory(root, true);
  const home = join(root, bindingId);
  const manifest = readManifest(home, options.signIn === true);
  if (manifest === null) {
    if (!options.signIn)
      throw new RunnerAccountHomeError("Agent account binding is not signed in on this runner");
  } else if (
    manifest.bindingId !== bindingId ||
    manifest.accountId !== accountId ||
    manifest.agent !== agent ||
    !sameProvider(options.provider, manifest.provider)
  )
    throw new RunnerAccountHomeError("Agent account binding belongs to another account");
  if (options.folders !== false)
    for (const folder of HOME_FOLDERS)
      if (!movedToDisk(home, folder)) privateDirectory(join(home, folder), true);
  return home;
}

export function markRunnerAccountSignedIn(
  home: string,
  account: RunnerAccount,
  agent: RunnerCodingAgent,
  provider?: ProviderCapability,
): void {
  const { accountId, bindingId } = RunnerAccountSchema.parse(account);
  const manifest = ManifestSchema.parse({ accountId, bindingId, agent, provider });
  if (provider && providerHomeAgent(provider) !== agent)
    throw new RunnerAccountHomeError("Provider integration mismatch");
  const current = readManifest(home, false);
  if (current) {
    if (
      !sameProvider(current.provider, provider) ||
      current.accountId !== manifest.accountId ||
      current.agent !== manifest.agent
    )
      throw new RunnerAccountHomeError("Agent account binding belongs to another account");
    return;
  }
  writePrivateFile(join(home, MANIFEST), `${JSON.stringify(manifest)}\n`);
}

const CREDENTIAL_LIMIT = 196_608;
const SIGN_IN_FILES = [
  PROVIDER_ACCESS_FILE,
  ...new Set(Object.values(RUNNER_AGENT_CREDENTIAL_FILES).flat()),
].filter((path) => path !== claudeCredentials.state);

export function onTmpfs(path: string): boolean {
  return Number(statfsSync(path).type) === TMPFS_MAGIC;
}

export function runnerAccountCache(
  agentHome: string,
  home: string,
  issueVm = existsSync(ISSUE_VM_MARKER),
  executionId?: string,
): { cache: string; state: string } | null {
  if (!issueVm) return null;
  const cache = join(agentHome, CACHES, basename(home));
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const disk = join(agentHome, STATE, basename(home));
  const state = join(disk, ".local", "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const idle = activeExecutions(home, executionId).length === 0;
  for (const folder of DISK_FOLDERS) {
    const target = join(disk, folder);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    try {
      linkToDisk(home, folder, target, idle);
    } catch (error) {
      journalCaught(error, "accounts.runnerAccountCache.link", null, "folder stays in the home");
    }
  }
  return { cache, state };
}

function linkToDisk(home: string, folder: string, target: string, idle: boolean) {
  const parent = openSync(
    join(home, dirname(folder)),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const link = `/proc/self/fd/${parent}/${basename(folder)}`;
    const info = lstatSync(link, { throwIfNoEntry: false });
    if (info?.isSymbolicLink() && readlinkSync(link) === target) return;
    if (info?.isSymbolicLink()) unlinkSync(link);
    else if (info?.isDirectory() && idle && readdirSync(link).length > 0) {
      const aside = `${link}.paws-moved`;
      cpSync(link, target, { recursive: true });
      rmSync(aside, { recursive: true, force: true });
      renameSync(link, aside);
      try {
        symlinkSync(target, link);
      } catch (error) {
        renameSync(aside, link);
        throw error;
      }
      rmSync(aside, { recursive: true, force: true });
      return;
    } else if (info) rmdirSync(link);
    symlinkSync(target, link);
  } finally {
    closeSync(parent);
  }
}

function movedToDisk(home: string, folder: string): boolean {
  const link = join(home, folder);
  return (
    (DISK_FOLDERS as readonly string[]).includes(folder) &&
    lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    readlinkSync(link) === join(dirname(dirname(home)), STATE, basename(home), folder)
  );
}

export function writeReturnedCredentials(
  home: string,
  executionId: string,
  files: string,
  verify = false,
) {
  const folder = join(home, RETURNED);
  const target = join(folder, ExecutionIdSchema.parse(executionId));
  withCredentialPath(folder, (entry) => mkdirSync(entry, { recursive: true, mode: 0o700 }), false);
  withCredentialPath(
    target,
    (entry) => {
      const temporary = `${entry}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, files, { mode: 0o600, flag: "wx" });
        renameSync(temporary, entry);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    false,
  );
  if (verify && readCredentialFile(target, RETURN_LIMIT)?.toString() !== files)
    throw new RunnerAccountHomeError("Unverified sign-in return");
}

function writerStopped(name: string, home: string): boolean {
  const pid = Number(/\.(\d+)-[0-9a-f-]{36}\.tmp$/.exec(name)?.[1]);
  if (!pid) return activeExecutions(home).length === 0;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function runnerSignInsLeft(agentHome: string) {
  const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
  const entries = (path: string) =>
    withCredentialPath(path + "/.", (dir) => readdirSync(dir, { withFileTypes: true })) ?? [];
  const left: string[] = [];
  for (const entry of entries(root)) {
    if (entry.name.startsWith(OPENCODE_EXECUTION_PREFIX) || !entry.isDirectory()) {
      left.push(entry.name);
      continue;
    }
    const home = join(root, entry.name);
    for (const { name } of entries(home)) {
      if (name.startsWith(".paws-codex-")) left.push(entry.name + "/" + name);
    }
    for (const path of SIGN_IN_FILES) {
      if (withCredentialPath(join(home, path), present)) left.push(`${entry.name}/${path}`);
      for (const staged of entries(dirname(join(home, path)))) {
        if (!staged.name.startsWith(`${basename(path)}.`) || !staged.name.endsWith(".tmp"))
          continue;
        const file = join(dirname(join(home, path)), staged.name);
        if (writerStopped(staged.name, home)) withCredentialPath(file, unlinkSync);
        else left.push(`${entry.name}/${dirname(path)}/${staged.name}`);
      }
    }
    for (const returned of entries(join(home, RETURNED)))
      left.push(`${entry.name}/${RETURNED}/${returned.name}`);
  }
  return left;
}

export function runnerAgentCredentials(
  agentHome: string,
  tmpfs = false,
): RunnerAgentCredentialStore & {
  writeProvider(
    account: RunnerAccount,
    policy: ProviderAccessPolicy,
    files: unknown,
    now: number,
  ): void;
  removeProvider(account: RunnerAccount, provider: ProviderCapability): void;
} {
  const files = (account: RunnerAccount, agent: RunnerCodingAgent) =>
    RUNNER_AGENT_CREDENTIAL_FILES[agent].map((path) => ({
      path,
      target: join(runnerAccountHome(agentHome, account), path),
    }));
  function clearSignIn(account: RunnerAccount, agent: RunnerCodingAgent) {
    for (const { path, target } of files(account, agent))
      if (path !== claudeCredentials.state) withCredentialPath(target, unlinkSync);
  }
  const returnedPath = (account: RunnerAccount, executionId: string) =>
    join(runnerAccountHome(agentHome, account), RETURNED, ExecutionIdSchema.parse(executionId));
  return {
    writeProvider(account, policy, received, now) {
      const access = providerAccess(policy, received, now);
      const { provider } = policy;
      const home = openRunnerAccountHome(agentHome, account, providerHomeAgent(provider), {
        provider,
        signIn: true,
      });
      if (tmpfs && !onTmpfs(dirname(home)))
        throw new RunnerAccountHomeError("Agent sign-ins on an issue VM need a tmpfs account root");
      markRunnerAccountSignedIn(home, account, providerHomeAgent(provider), provider);
      const path = join(home, PROVIDER_ACCESS_FILE);
      privateDirectory(dirname(path), true);
      withCredentialPath(path, (entry) => writePrivateFile(entry, JSON.stringify(access)), false);
    },
    removeProvider(account, provider) {
      const home = openRunnerAccountHome(agentHome, account, providerHomeAgent(provider), {
        provider,
        folders: false,
      });
      if (activeExecutions(home).length) return;
      const path = join(home, PROVIDER_ACCESS_FILE);
      privateDirectory(dirname(path), true);
      withCredentialPath(path, unlinkSync);
    },
    write(account, agent, written, replace = false) {
      const selected = runnerCredentialProfile(agent);
      const { profile, modes } = selected;
      if (tmpfs && profile.id === "opencode") {
        const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
        if (!onTmpfs(existsSync(root) ? root : agentHome))
          throw new RunnerAccountHomeError("OpenCode requires a tmpfs account root");
      }
      const paths = selected.validate(written);
      const key = written.find((file) => file.path === profile.key);
      if (account.route || key) {
        const invalid = new RunnerAccountHomeError("Agent sign-in is unsafe");
        if (!key) throw invalid;
        let value;
        try {
          value = JSON.parse(Buffer.from(key.data, "base64").toString());
        } catch {
          throw invalid;
        }
        if (
          !Bun.deepEquals(value?.route, account.route, true) ||
          (account.route &&
            (written.length !== 1 ||
              account.route.agent !== agent ||
              value.agent !== agent ||
              value.kind !== "api_key" ||
              typeof value.key !== "string" ||
              !/^\S{1,512}$/.test(value.key) ||
              value.key.includes("\0")))
        )
          throw invalid;
      }
      const home = openRunnerAccountHome(agentHome, account, agent, { signIn: true });
      if (tmpfs && !onTmpfs(dirname(home)))
        throw new RunnerAccountHomeError("Agent sign-ins on an issue VM need a tmpfs account root");
      markRunnerAccountSignedIn(home, account, agent);
      const busy = activeExecutions(home).length > 0;
      const claude = profile.id === claudeCredentials.id ? profile : undefined;
      const oauth = claude && paths.has(claude.oauth);
      const incoming = modes.find((path) => paths.has(path));
      if (
        incoming &&
        modes.some((path) => path !== incoming && withCredentialPath(join(home, path), present))
      )
        throw new RunnerAccountHomeError("Agent sign-in is unsafe");
      for (const file of written) {
        if (oauth && (file.path === claude.stored || file.path === claude.key)) continue;
        const target = join(home, file.path);
        let folder = home;
        for (const part of relative(home, dirname(target)).split(sep).filter(Boolean))
          privateDirectory((folder = join(folder, part)), true);
        if (
          ((busy && !replace && file.path !== claude?.oauth) || file.path === claude?.state) &&
          present(target)
        )
          continue;
        withCredentialPath(
          target,
          (entry) => writePrivateFile(entry, Buffer.from(file.data, "base64")),
          false,
        );
      }
    },
    validate: (agent, payload) => runnerCredentialProfile(agent).validate(payload),
    hasHome: (account) => present(runnerAccountHome(agentHome, account)),
    busy: (account) => activeExecutions(runnerAccountHome(agentHome, account)).length > 0,
    readReturned: (account, executionId) =>
      readCredentialFile(returnedPath(account, executionId), RETURN_LIMIT),
    dropReturned: (account, executionId) => {
      withCredentialPath(returnedPath(account, executionId), unlinkSync);
    },
    leased(account, agent) {
      const path = runnerCredentialProfile(agent).profile.stored;
      const data = readCredentialFile(join(runnerAccountHome(agentHome, account), path))?.toString(
        "base64",
      );
      return !!data && accessCredentialExpiry([{ path, data }]) !== null;
    },
    clearSignIn,
    remove(account, agent) {
      const home = runnerAccountHome(agentHome, account);
      if (agent === "codex" && !activeExecutions(home).length) retireCodexTurns(home);
      clearSignIn(account, agent);
      withCredentialPath(join(runnerAccountHome(agentHome, account), RETURNED), (entry) =>
        rmSync(entry, { recursive: true, force: true }),
      );
    },
  };
}

export function returnRunnerAgentCredentials(
  home: string,
  agent: RunnerCodingAgent,
  executionId: string,
  publish: (files: RunnerAgentCredentialFiles) => void,
  signingIn = false,
): void {
  const { files, profile, validate } = runnerCredentialProfile(agent);
  const claude = profile.id === claudeCredentials.id ? profile : undefined;
  const oauth = claude && withCredentialPath(join(home, claude.oauth), present);
  if (!signingIn && oauth) return;
  const read: RunnerAgentCredentialFiles = [];
  const raw = new Map<string, Buffer>();
  for (const path of files) {
    if (oauth && (path === claude.stored || path === claude.key)) continue;
    let data = readCredentialFile(join(home, path));
    if (data && path !== claude?.state) raw.set(path, data);
    if (data && path === claude?.state) data = claude.stateForReturn(data);
    if (data) read.push({ path, data: data.toString("base64") });
  }
  validate(read);
  publish(read);
  if (activeExecutions(home, executionId).length > 0) return;
  for (const path of raw.keys()) withCredentialPath(join(home, path), unlinkSync);
  if (activeExecutions(home, executionId).length === 0) return;
  for (const [path, data] of raw)
    withCredentialPath(
      join(home, path),
      (entry) => {
        if (present(entry)) return;
        const temporary = `${entry}.${randomUUID()}.tmp`;
        writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
        renameSync(temporary, entry);
      },
      false,
    );
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// Security: The agent can replace its configuration directory as well as the sign-in file.
function withCredentialPath<T>(path: string, act: (entry: string) => T, optional = true): T | null {
  if (!isAbsolute(path)) throw new RunnerAccountHomeError("Agent sign-in path must be absolute");
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let folder = openSync("/", flags);
  try {
    for (const part of dirname(path).split(sep).filter(Boolean)) {
      const next = openSync(`/proc/self/fd/${folder}/${part}`, flags);
      closeSync(folder);
      folder = next;
    }
    return act(`/proc/self/fd/${folder}/${basename(path)}`);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    closeSync(folder);
  }
}

function readCredentialFile(
  path: string,
  limit = CREDENTIAL_LIMIT,
  runnerWritten = false,
): Buffer | null {
  const descriptor = withCredentialPath(path, (entry) =>
    openSync(entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  );
  if (descriptor === null) return null;
  try {
    const info = fstatSync(descriptor);
    if (
      runnerWritten &&
      (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600 || info.nlink !== 1)
    )
      throw new RunnerAccountHomeError("Invalid provider credential permissions");
    if (!info.isFile() || info.nlink !== 1 || info.size > limit)
      throw new RunnerAccountHomeError("Agent sign-in file is unsafe");
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function providerSignInReady(
  agentHome: string,
  account: RunnerAccount,
  policy: ProviderAccessPolicy,
): boolean {
  try {
    const home = openRunnerAccountHome(agentHome, account, providerHomeAgent(policy.provider), {
      provider: policy.provider,
      folders: false,
    });
    const path = join(home, PROVIDER_ACCESS_FILE);
    const folder = lstatSync(dirname(path));
    if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077) !== 0)
      return false;
    const data = readCredentialFile(path, CREDENTIAL_LIMIT, true);
    if (!data) return false;
    providerAccess(
      policy,
      [{ path: PROVIDER_ACCESS_FILE, data: data.toString("base64") }],
      Date.now(),
    );
    return true;
  } catch {
    // Security: Never return details of a rejected credential to the worker result.
    return false;
  }
}

export function runnerAccountBindings(agentHome: string): RunnerAccountCapability["bindings"] {
  const root = join(agentHome, RUNNER_ACCOUNT_HOMES);
  let names: string[];
  try {
    privateDirectory(root, false);
    names = readdirSync(root).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      journalCaught(error, "accounts.runnerAccountBindings", null, "optional file may be absent");
      return [];
    }
    throw error;
  }
  const held: RunnerAccountCapability["bindings"] = [];
  for (const name of names) {
    if (held.length >= 64) break;
    if (!RunnerAccountSchema.shape.bindingId.safeParse(name).success) continue;
    try {
      const home = join(root, name);
      privateDirectory(home, false);
      const manifest = readManifest(home, false);
      if (manifest?.bindingId === name && !runnerAccountAgentUnsupported(manifest.agent))
        held.push(
          manifest.provider
            ? { bindingId: name, agent: manifest.provider.providerId, provider: manifest.provider }
            : { bindingId: name, agent: manifest.agent },
        );
    } catch (error) {
      journalCaught(error, "accounts.runnerAccountBindings.binding", null);
    }
  }
  return held;
}

export function holdRunnerAccountHome(
  home: string,
  executionId: string,
  holder: { scope: string },
): void {
  const active = join(home, ACTIVE);
  privateDirectory(active, true);
  writeHold(home, executionId, { scope: holder.scope });
  const publisher = readLock(join(home, PUBLISHING));
  if (publisher && publisher !== "stale") {
    releaseRunnerAccountHome(home, executionId);
    throw new RunnerAccountHomeError("This agent account is signing in on the runner");
  }
}

export function confirmRunnerAccountHold(
  home: string,
  executionId: string,
  holder: { scope: string; pid: number; born: string },
): void {
  writeHold(home, executionId, holder);
}

function writeHold(home: string, executionId: string, holder: Hold): void {
  writePrivateFile(
    join(home, ACTIVE, ExecutionIdSchema.parse(executionId)),
    JSON.stringify(HoldSchema.parse(holder)),
  );
}

export function releaseRunnerAccountHome(home: string, executionId: string): void {
  rmSync(join(home, ACTIVE, ExecutionIdSchema.parse(executionId)), { force: true });
}

export function publishRunnerAccountHome(
  home: string,
  executionId: string,
  publish: () => void,
): void {
  const born = startTime(process.pid);
  if (!born) throw new RunnerAccountHomeError("Runner sign-in process is unavailable");
  const lock = join(home, PUBLISHING);
  const owner = readLock(lock);
  if (owner && owner !== "stale")
    throw new RunnerAccountHomeError("Another sign-in is publishing this agent account");
  if (owner === "stale") rmSync(lock, { force: true });
  let descriptor: number;
  try {
    descriptor = openSync(lock, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new RunnerAccountHomeError("Another sign-in is publishing this agent account");
    throw error;
  }
  try {
    try {
      writeSync(descriptor, JSON.stringify({ pid: process.pid, born }));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    const busy = activeExecutions(home, executionId);
    if (busy.length)
      throw new RunnerAccountHomeError(
        "Work is still running with this agent account. Let it finish or stop it, then sign in again.",
      );
    publish();
  } finally {
    rmSync(lock, { force: true });
  }
}

export function activeExecutions(home: string, except?: string): string[] {
  return (
    withCredentialPath(join(home, ACTIVE) + "/.", (active) => activeHolds(active, except)) ?? []
  );
}

function activeHolds(active: string, except?: string) {
  const names = readdirSync(active);
  const live: string[] = [];
  for (const name of names) {
    if (name === except || !ExecutionIdSchema.safeParse(name).success) continue;
    const state = readHold(join(active, name), name);
    if (state === "stale") rmSync(join(active, name), { force: true });
    else if (state) live.push(name);
  }
  return live;
}

function readShared(path: string): { text: string; modified: number } | "live" | "stale" | null {
  try {
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return { modified: fstatSync(descriptor).mtimeMs, text: readFileSync(descriptor, "utf8") };
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      journalCaught(error, "accounts.readShared", null, "optional file may be absent");
      return null;
    }
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return "stale";
    if ((error as NodeJS.ErrnoException).code === "EACCES") return "live";
    throw error;
  }
}

function admitting(modified: number): "live" | "stale" {
  return Date.now() - modified < ADMISSION_MS ? "live" : "stale";
}

function readLock(path: string): "live" | "stale" | null {
  const file = readShared(path);
  if (file === null || typeof file === "string") return file;
  let lock: z.infer<typeof LockSchema>;
  try {
    lock = LockSchema.parse(JSON.parse(file.text));
  } catch (caughtError1) {
    journalCaught(caughtError1, "accounts.readLock.parse", null);
    return admitting(file.modified);
  }
  return startTime(lock.pid) === lock.born ? "live" : "stale";
}

function readHold(path: string, executionId: string): "live" | "stale" | null {
  const file = readShared(path);
  if (file === null || typeof file === "string") return file;
  let hold: Hold;
  try {
    hold = HoldSchema.parse(JSON.parse(file.text));
  } catch (caughtError1) {
    journalCaught(caughtError1, "accounts.readHold.parse", null);
    return admitting(file.modified);
  }
  if (listExecutionProcesses(hold.scope).some((entry) => entry.executionId === executionId))
    return "live";
  if (hold.pid === undefined || hold.born === undefined) return admitting(file.modified);
  return startTime(hold.pid) === hold.born ? "live" : "stale";
}

function readManifest(home: string, create: boolean): z.infer<typeof ManifestSchema> | null {
  try {
    privateDirectory(home, create);
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") {
      journalCaught(error, "accounts.readManifest", null, "optional file may be absent");
      return null;
    }
    throw error;
  }
  let text: string;
  try {
    const descriptor = openSync(join(home, MANIFEST), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = fstatSync(descriptor);
      if (
        !info.isFile() ||
        info.size > 4096 ||
        info.uid !== process.getuid?.() ||
        (info.mode & 0o077) !== 0
      )
        throw new RunnerAccountHomeError("Agent account binding manifest is unsafe");
      text = readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      journalCaught(error, "accounts.readManifest.open", null, "optional file may be absent");
      return null;
    }
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new RunnerAccountHomeError("Agent account binding manifest is unsafe");
    throw error;
  }
  return ManifestSchema.parse(JSON.parse(text));
}

function privateDirectory(path: string, create: boolean): void {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    journalCaught(error, "accounts.privateDirectory", null, "path may not exist yet");
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (failed) {
      if ((failed as NodeJS.ErrnoException).code !== "EEXIST") throw failed;
      journalCaught(failed, "accounts.privateDirectory.mkdirSync", null, "path may already exist");
    }
    info = lstatSync(path);
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new RunnerAccountHomeError("Agent account home path is not a private directory");
  if (info.uid !== process.getuid?.())
    throw new RunnerAccountHomeError("Agent account home belongs to another user");
  if ((info.mode & 0o7777) !== 0o700) chmodSync(path, 0o700);
}

export function openRunnerWorkRoot(workRoot: string): void {
  mkdirSync(dirname(workRoot), { recursive: true, mode: 0o700 });
  privateDirectory(workRoot, true);
}

export function* removeRunnerTreeSteps(path: string): Generator<void, void> {
  const info = lstatSync(path);
  if (!info.isDirectory()) {
    unlinkSync(path);
    yield;
    return;
  }
  if (info.uid === process.getuid?.()) chmodSync(path, 0o700);
  let names: string[];
  try {
    names = readdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    names = [];
  }
  for (const name of names) yield* removeRunnerTreeSteps(join(path, name));
  rmdirSync(path);
  yield;
}

function writePrivateFile(path: string, text: string | Buffer): void {
  const temporary = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
      writeSync(descriptor, typeof text === "string" ? Buffer.from(text) : text);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  if (!lstatSync(path).isFile()) throw new RunnerAccountHomeError("Agent account file is unsafe");
}

function codexTurnLocation(home: string) {
  const parent = onTmpfs(home) ? home : "/dev/shm";
  const prefix = ".paws-codex-" + createHash("sha256").update(home).digest("hex") + "-";
  return { parent, prefix };
}

// Invariant: Only final removal can retire turns. A paused handoff still needs its in-memory copy.
function retireCodexTurns(home: string) {
  if (!present(home)) return;
  const { parent, prefix } = codexTurnLocation(home);
  withCredentialPath(parent + "/.", (dir) => {
    for (const name of readdirSync(dir)) {
      if (
        !name.startsWith(prefix) ||
        !ExecutionIdSchema.safeParse(name.slice(prefix.length)).success
      )
        continue;
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isDirectory() && info.uid === process.getuid!())
        rmSync(path, { recursive: true, force: true });
    }
  });
}

// Security: An atomic CLI write replaces the auth link itself. Keep replacements off the checkout and disk.
export function codexAccountTurn(home: string, executionId: string, recovery = false) {
  const path = ".codex/auth.json";
  const source = join(home, path);
  const { parent, prefix } = codexTurnLocation(home);
  const invalid = new RunnerAccountHomeError("Cannot verify the Codex turn sign-in");
  if (!onTmpfs(parent)) throw invalid;
  const root = join(parent, prefix + ExecutionIdSchema.parse(executionId));
  const turnDirectory = join(root, ".codex");
  const target = join(root, path);
  const check = (entry: string) => {
    const info = lstatSync(entry);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
      throw invalid;
  };
  if (recovery && present(root)) {
    check(root);
    // Security: A detached service can outlive its worker.
    if (present(join(root, ".helper-unit"))) throw invalid;
    if (present(turnDirectory)) check(turnDirectory);
  } else mkdirSync(root, { mode: 0o700 });
  const replaced = () =>
    withCredentialPath(target, (entry) => {
      const info = lstatSync(entry);
      if (!info.isSymbolicLink()) return true;
      if (readlinkSync(entry) !== source) throw invalid;
      return false;
    });
  const observed = join(root, "observed");
  const saved = join(observed, path);
  for (const folder of [observed, dirname(saved)]) {
    if (!present(folder)) mkdirSync(folder, { mode: 0o700 });
    check(folder);
  }
  const raw = (data: Buffer) => ({ path, data: data.toString("base64") });
  function decoded(data: string) {
    try {
      return JSON.parse(Buffer.from(data, "base64").toString());
    } catch {
      // Security: Parsing errors can include credential bytes.
      throw invalid;
    }
  }
  function observe(files: RunnerAgentCredentialFiles, remember = false) {
    const earlier = readCredentialFile(saved);
    if (!replaced() && !earlier) return;
    if (files.length !== 1) throw invalid;
    if (files[0]?.path === ".paws/api-key.json") {
      const value = decoded(files[0].data);
      if (
        earlier ||
        value?.kind !== "api_key" ||
        value.agent !== "codex" ||
        typeof value.key !== "string" ||
        !/^\S{1,512}$/.test(value.key)
      )
        throw invalid;
      return;
    }
    const baseline = rotatingRunnerCredential(files);
    if (!baseline) {
      if (earlier || accessCredentialExpiry(files) === null) throw invalid;
      if (remember)
        withCredentialPath(
          target,
          (entry) => {
            const link = entry + "." + randomUUID();
            symlinkSync(source, link);
            renameSync(link, entry);
          },
          false,
        );
      return;
    }
    if (baseline.agent !== "codex" || !baseline.access || baseline.issuedAt === null) throw invalid;
    let latest = baseline.issuedAt;
    let selected = files[0]!;
    const replacement = replaced() ? readCredentialFile(target) : null;
    for (const data of [earlier, replacement]) {
      if (!data) continue;
      const candidate = raw(data);
      const next = rotatingRunnerCredential([candidate]);
      if (
        !next?.access ||
        next.issuedAt === null ||
        (baseline.deviceAccount && baseline.deviceAccount !== next.deviceAccount)
      )
        throw invalid;
      if (
        next.issuedAt === latest &&
        !isDeepStrictEqual(decoded(selected.data), decoded(candidate.data))
      )
        throw invalid;
      if (next.issuedAt <= latest) continue;
      latest = next.issuedAt;
      selected = candidate;
      if (remember && data === replacement)
        withCredentialPath(saved, (entry) => writePrivateFile(entry, data), false);
    }
    files.splice(0, files.length, selected);
  }
  return {
    directory: turnDirectory,
    remember(mask: (folder: string) => void) {
      if (present(saved)) mask(observed);
      if (!replaced()) return;
      mask(root);
      const current = readCredentialFile(source);
      if (current) observe([raw(current)], true);
      else if (!readCredentialFile(join(home, ".paws/api-key.json"))) throw invalid;
    },
    renew(files: RunnerAgentCredentialFiles) {
      observe(files);
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
