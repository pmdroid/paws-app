import {
  VmProviderError,
  type VmErrorCode,
  type VmExecResult,
  type VmOperation,
} from "../../../src/plugins/api";
import {
  adoptVmCommand,
  assertCommand,
  assertVmName,
  isExeDevPoolName,
  newVmCommand,
  shellQuote,
} from "./commands";
import { abortable, readCapped } from "./response";
import {
  exeDevVmState,
  type ExeDev,
  type ExeDevCreatedVm,
  type ExeDevOperation,
  type ExeDevPool,
  type ExeDevVm,
  type ExeDevVmSize,
} from "./types";

export const EXE_DEV_ENDPOINT = "https://exe.dev/exec";

export const EXE_DEV_EXEC_LIMIT_MS = 30_000;

export type ExeDevFetch = (url: string, init: RequestInit) => Promise<Response>;

type VmTokenReader = () => string | null | Promise<string | null>;

export type ExeDevOptions = {
  readToken: VmTokenReader;
  /* Security: Adds the check that a VM isn't public. It needs a token that may run `share show`. The installed plugin always makes it. */
  checkSharing?: boolean;
  fetch?: ExeDevFetch;
  timeoutMs?: Partial<Record<ExeDevOperation, number>>;
  maxResponseBytes?: Partial<Record<ExeDevOperation, number>>;
  caught?: (error: unknown, where: string) => void;
  log?: (line: string) => void;
};

export const DEFAULT_TIMEOUT_MS: Readonly<Record<ExeDevOperation, number>> = {
  createVm: 120_000,
  deleteVm: 120_000,
  pauseVm: 120_000,
  getVm: 15_000,
  listVms: 10_000,
  // Why: A little past exe.dev's own limit, so its 504 arrives before Paws gives up.
  execVm: EXE_DEV_EXEC_LIMIT_MS + 5_000,
  listPools: 15_000,
  adoptVm: EXE_DEV_EXEC_LIMIT_MS + 5_000,
  resumeVm: 120_000,
  closeInbound: 15_000,
};

const DEFAULT_MAX_RESPONSE_BYTES: Readonly<Record<ExeDevOperation, number>> = {
  createVm: 64 * 1024,
  deleteVm: 64 * 1024,
  pauseVm: 64 * 1024,
  getVm: 64 * 1024,
  listVms: 1024 * 1024,
  execVm: 8 * 1024 * 1024,
  listPools: 64 * 1024,
  adoptVm: 64 * 1024,
  resumeVm: 64 * 1024,
  closeInbound: 64 * 1024,
};

const TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
const STATUS_WORD = /^[a-z][a-z0-9_-]{0,31}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const TEAM = "the team";
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function createExeDev(options: ExeDevOptions): ExeDev {
  const fetcher: ExeDevFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const caught = options.caught ?? (() => {});
  const timeout = { ...DEFAULT_TIMEOUT_MS, ...options.timeoutMs };
  const maxBytes = { ...DEFAULT_MAX_RESPONSE_BYTES, ...options.maxResponseBytes };

  async function call(
    operation: ExeDevOperation,
    vm: string,
    body: string,
    accept: string,
    timeoutMs: number,
  ): Promise<{ status: number; contentType: string | null; text: string }> {
    const token = await bearer(operation, options.readToken, caught);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await abortable(
        fetcher(EXE_DEV_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept,
            "Content-Type": "text/plain; charset=utf-8",
            "User-Agent": "paws",
          },
          body,
          redirect: "error",
          signal: controller.signal,
        }),
        controller.signal,
      );
      const limit = maxBytes[operation];
      const text = await readCapped(response, limit, controller.signal);
      if (text === null) {
        if (!response.ok) throw httpError(operation, vm, response.status, null);
        throw new VmProviderError(
          operation,
          "invalid_response",
          `exe.dev ${operation} for ${vm}: response is larger than ${limit} bytes.`,
          response.status,
        );
      }
      const ran = operation === "execVm" && response.status === 422;
      if (!response.ok && !ran) throw httpError(operation, vm, response.status, text);
      return { status: response.status, contentType: response.headers.get("content-type"), text };
    } catch (error) {
      if (error instanceof VmProviderError) throw error;
      if (controller.signal.aborted) {
        throw new VmProviderError(
          operation,
          "timeout",
          `exe.dev ${operation} for ${vm} did not finish within ${timeoutMs} ms.`,
        );
      }
      caught(error, "client.call");
      throw new VmProviderError(
        operation,
        "unknown",
        `exe.dev ${operation} for ${vm}: the request failed before a response arrived.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function quietToken(): Promise<string | null> {
    try {
      return await options.readToken();
    } catch (error) {
      caught(error, "client.quietToken.read");
      return null;
    }
  }

  async function verifyInbound(
    name: string,
    operation: "closeInbound" | "createVm" | "resumeVm" = "closeInbound",
  ): Promise<void> {
    const vm = assertVmName(operation, name);
    try {
      const { status, text } = await call(
        "closeInbound",
        vm,
        `share show ${vm} --json`,
        "application/json",
        timeout.closeInbound,
      );
      checkPrivate(vm, status, text);
    } catch (error) {
      if (!(error instanceof VmProviderError) || error.code !== "unauthorized") throw error;
      if (/\bvm\b.*\bnot found\b|\bno such vm\b/i.test(error.detail ?? "")) throw error;
      throw new VmProviderError(
        operation,
        "unauthorized",
        `exe.dev didn't let Paws check who can open ${vm}. Its API token must also be allowed to run "share show". An admin can save one that is on the exe.dev page under Workspace › Plugins.`,
        error.status,
      );
    }
  }

  /* Why: Paws deletes a VM that it can't check after creating or waking it, so a token that may not check one never creates or wakes it. A sleeping VM holds work, so it's woken only when exe.dev said who can open it. Before a create any other answer is fine, since the VM is checked again when it runs. */
  async function checkSharingAllowed(
    name: string,
    operation: "createVm" | "resumeVm" = "createVm",
  ): Promise<void> {
    try {
      await verifyInbound(name, operation);
    } catch (error) {
      if (!(error instanceof VmProviderError) || error.operation === operation) throw error;
      const shared = error.code === "unknown" && error.status === 200 && error.detail === null;
      if (operation === "resumeVm" && !shared) throw error;
      caught(error, "client.checkSharingAllowed");
    }
  }

  async function setPaused(operation: "pauseVm" | "resumeVm", name: string): Promise<void> {
    const vm = assertVmName(operation, name);
    const command = operation === "pauseVm" ? "pause" : "resume";
    const { status, text } = await call(
      operation,
      vm,
      `${command} ${vm} --json`,
      "application/json",
      timeout[operation],
    );
    checkCommandSuccess(operation, vm, status, text);
  }

  async function unlisted(vm: string): Promise<boolean> {
    try {
      const { status, text } = await call(
        "getVm",
        vm,
        `ls ${vm}`,
        "application/json",
        timeout.getVm,
      );
      parseListed(vm, status, text);
      return false;
    } catch (error) {
      caught(error, "client.unlisted.call");
      return error instanceof VmProviderError && error.code === "missing";
    }
  }

  return {
    id: "exe-dev",

    async createVm(name, size, request) {
      const vm = assertVmName("createVm", name);
      const command = newVmCommand(vm, size, request?.image);
      try {
        const { status, text } = await call(
          "createVm",
          vm,
          command,
          "application/json",
          timeout.createVm,
        );
        return { ...parseCreated(vm, status, text), id: vm };
      } catch (error) {
        if (!sizeRefusal(error, size)) throw error;
        throw sizeRefused(error, vm, command, await quietToken());
      }
    },

    async listVms() {
      const { status, text } = await call(
        "listVms",
        TEAM,
        "ls",
        "application/json",
        timeout.listVms,
      );
      const body = parseJson(text);
      commandFailure("listVms", TEAM, status, body);
      if (!isRecord(body) || !Array.isArray(body["vms"])) throw invalid("listVms", TEAM, status);
      const entries: unknown[] = body["vms"];
      return entries.map((entry) => {
        const name = isRecord(entry) ? entry["vm_name"] : undefined;
        if (!isDest(name)) throw invalid("listVms", TEAM, status);
        return listedVm("listVms", name, status, entry);
      });
    },

    async listPools() {
      const { status, text } = await call(
        "listPools",
        TEAM,
        "pool list",
        "application/json",
        timeout.listPools,
      );
      return parsePools(status, text);
    },

    async adoptVm(name, pool) {
      const command = adoptVmCommand(name, pool);
      try {
        const { status, text } = await call(
          "adoptVm",
          name,
          command,
          "application/json",
          timeout.adoptVm,
        );
        if (text.trim().length > 0) commandFailure("adoptVm", name, status, parseJson(text));
      } catch (error) {
        if (!(error instanceof VmProviderError) || error.detail === null) throw error;
        const said = exeDevSaid(error.detail, await quietToken());
        throw new VmProviderError(
          "adoptVm",
          error.code,
          `exe.dev refused moving ${name} to pool ${pool}: ${said}`,
          error.status,
          error.detail,
        );
      }
    },

    async deleteVm(name) {
      const vm = assertVmName("deleteVm", name);
      try {
        const { status, text } = await call(
          "deleteVm",
          vm,
          `rm ${vm}`,
          "application/json",
          timeout.deleteVm,
        );
        checkCommandSuccess("deleteVm", vm, status, text);
        return "deleted";
      } catch (error) {
        if (error instanceof VmProviderError && error.code === "missing") {
          caught(error, "client.deleteVm.call");
          return "missing";
        }
        if (
          error instanceof VmProviderError &&
          error.code === "invalid_response" &&
          (await unlisted(vm))
        ) {
          caught(error, "client.deleteVm.call");
          return "missing";
        }
        throw error;
      }
    },

    ...(options.checkSharing
      ? { checkSharingAllowed, verifyInbound: (name: string) => verifyInbound(name) }
      : {}),
    pauseVm: (name) => setPaused("pauseVm", name),
    resumeVm: (name) => setPaused("resumeVm", name),

    async getVm(name) {
      const vm = assertVmName("getVm", name);
      const { status, text } = await call(
        "getVm",
        vm,
        `ls ${vm}`,
        "application/json",
        timeout.getVm,
      );
      const listed = parseListed(vm, status, text);
      return { ...listed, state: exeDevVmState(listed.status) };
    },

    async execVm(name, command, execOptions: { timeoutMs?: number } = {}) {
      const vm = assertVmName("execVm", name);
      const line = assertCommand(command);
      const requested = execOptions.timeoutMs;
      const ms =
        requested !== undefined && Number.isFinite(requested) && requested > 0
          ? Math.min(requested, timeout.execVm)
          : timeout.execVm;
      const { status, contentType, text } = await call(
        "execVm",
        vm,
        `ssh ${vm} ${shellQuote(line)}`,
        "application/x-ndjson",
        ms,
      );
      return parseExec(vm, status, contentType, text, quietToken, options.log);
    },
  };
}

async function bearer(
  operation: VmOperation,
  read: VmTokenReader,
  caught: NonNullable<ExeDevOptions["caught"]>,
): Promise<string> {
  let token: string | null;
  try {
    token = await read();
  } catch (error) {
    caught(error, "client.bearer.read");
    token = null;
  }
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (trimmed.length === 0 || !TOKEN.test(trimmed)) {
    throw new VmProviderError(
      operation,
      "no_token",
      `exe.dev ${operation}: the exe.dev token is missing or unreadable. An admin can save it on the exe.dev page under Workspace › Plugins.`,
    );
  }
  return trimmed;
}

function httpError(
  operation: VmOperation,
  vm: string,
  status: number,
  text: string | null,
): VmProviderError {
  if (status === 504) {
    const detail =
      operation === "execVm"
        ? `the command is still running on the VM or timed out there; exe.dev stops waiting after ${EXE_DEV_EXEC_LIMIT_MS / 1000} s`
        : operation === "adoptVm"
          ? `exe.dev stops waiting after ${EXE_DEV_EXEC_LIMIT_MS / 1000} s, and the move can take several minutes, so it may still be running`
          : "exe.dev stopped waiting for the request";
    return new VmProviderError(
      operation,
      "timeout",
      `exe.dev ${operation} for ${vm} got HTTP 504: ${detail}.`,
      status,
    );
  }
  const detail = text === null ? null : errorText(text);
  const code = codeFor(status, detail);
  return new VmProviderError(
    operation,
    code,
    `exe.dev ${operation} for ${vm} failed with HTTP ${status} (${code}).`,
    status,
    detail,
  );
}

const SIZE_FLAGS = /^--(?:(?:cpu|memory|disk|image|pool)=|standalone$)/;
const MAX_DETAIL = 300;

function sizeRefusal(
  error: unknown,
  size: ExeDevVmSize | undefined,
): error is VmProviderError & { detail: string } {
  return (
    error instanceof VmProviderError &&
    error.detail !== null &&
    (error.code === "unknown" || error.code === "missing") &&
    size !== undefined &&
    Object.values(size).some((value) => value !== undefined)
  );
}

export function sizeRefused(
  error: VmProviderError & { detail: string },
  vm: string,
  command: string,
  token: string | null,
): VmProviderError {
  const flags = command.split(" ").filter((flag) => SIZE_FLAGS.test(flag));
  let change = "Change the VM size in Settings.";
  if (flags.includes("--standalone"))
    change =
      "Turn off standalone issue VMs in Settings, or ask exe.dev to enable them for your team.";
  else if (flags.some((flag) => flag.startsWith("--pool=")))
    change = "Change the VM size in Settings or choose another pool.";
  return new VmProviderError(
    "createVm",
    error.code,
    `exe.dev refused Create VM for ${vm} with ${flags.join(" ")}: ${exeDevSaid(error.detail, token)} ${change}`,
    error.status,
    error.detail,
  );
}

function exeDevSaid(detail: string, token: string | null): string {
  const trimmed = token?.trim();
  const said = (trimmed ? detail.replaceAll(trimmed, "[redacted]") : detail)
    // oxlint-disable-next-line no-control-regex -- exe.dev's text goes on one line of the page
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim();
  const shown = said.length > MAX_DETAIL ? `${said.slice(0, MAX_DETAIL - 1)}…` : said;
  return `${shown}${/[.!?…]$/.test(shown) ? "" : "."}`;
}

function codeFor(status: number, error: string | null): VmErrorCode {
  if (error !== null && /\bvm name\b.*\bnot available\b/i.test(error)) return "name_unavailable";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 409) return "conflict";
  if (status === 404 || status === 410) return "missing";
  if (status === 429) return "rate_limited";
  if (error !== null) {
    const lower = error.toLowerCase();
    if (lower.includes("already exists")) return "conflict";
    if (lower.includes("not found") || lower.includes("no such vm")) return "missing";
    if (lower.includes("rate limit") || lower.includes("too many requests")) return "rate_limited";
  }
  return "unknown";
}

function errorText(text: string): string | null {
  const parsed = parseJson(text);
  if (isRecord(parsed) && typeof parsed["error"] === "string") return parsed["error"];
  return null;
}

function parseCreated(vm: string, status: number, text: string): ExeDevCreatedVm {
  const body = parseJson(text);
  commandFailure("createVm", vm, status, body);
  if (!isRecord(body) || body["vm_name"] !== vm) throw invalid("createVm", vm, status);
  const sshDest = body["ssh_dest"];
  const httpsUrl = body["https_url"];
  if (!isDest(sshDest) || !isHttpsUrl(httpsUrl)) throw invalid("createVm", vm, status);
  return { name: vm, sshDest, httpsUrl };
}

function checkCommandSuccess(
  operation: VmOperation,
  vm: string,
  status: number,
  text: string,
): void {
  if (text.trim().length === 0) return;
  const body = parseJson(text);
  if (body === undefined) throw invalid(operation, vm, status);
  commandFailure(operation, vm, status, body);
}

/* Security: The shape is ShareShowResponse in exe.dev's own SDK, @exedev/sdk. Only an answer that says "private" for this VM passes. A share link lets in anyone who has an exe.dev account, so it counts as public. Users, teams and single sign-on are people the account's owner chose. */
function checkPrivate(vm: string, status: number, text: string): void {
  const body = parseJson(text);
  commandFailure("closeInbound", vm, status, body);
  if (!isRecord(body) || body["vm_name"] !== vm) throw invalid("closeInbound", vm, status);
  const links = body["links"];
  if (!Array.isArray(links) || (body["status"] !== "private" && body["status"] !== "public"))
    throw invalid("closeInbound", vm, status);
  if (body["status"] === "private" && links.length === 0) return;
  throw new VmProviderError(
    "closeInbound",
    "unknown",
    body["status"] === "public"
      ? `exe.dev shows ${vm} to the public. Paws gives work only to private VMs.`
      : `${vm} has a share link on exe.dev. Paws gives work only to VMs without one.`,
    status,
  );
}

function parseListed(vm: string, status: number, text: string): ExeDevVm {
  const body = parseJson(text);
  commandFailure("getVm", vm, status, body);
  if (!isRecord(body) || !Array.isArray(body["vms"])) throw invalid("getVm", vm, status);
  const entries: unknown[] = body["vms"];
  if (!entries.every(isRecord)) throw invalid("getVm", vm, status);
  const matches = entries.filter((entry) => entry["vm_name"] === vm);
  if (matches.length === 0) {
    throw new VmProviderError("getVm", "missing", `exe.dev getVm: ${vm} is not listed.`, status);
  }
  const entry = matches[0];
  if (matches.length > 1 || entry === undefined) throw invalid("getVm", vm, status);
  return listedVm("getVm", vm, status, entry);
}

function listedVm(operation: VmOperation, vm: string, status: number, entry: unknown): ExeDevVm {
  if (!isRecord(entry)) throw invalid(operation, vm, status);
  const state = entry["status"];
  const sshDest = entry["ssh_dest"];
  const httpsUrl = entry["https_url"];
  const region = entry["region"] ?? null;
  if (
    typeof state !== "string" ||
    !STATUS_WORD.test(state) ||
    !isDest(sshDest) ||
    !isHttpsUrl(httpsUrl) ||
    (region !== null && (typeof region !== "string" || !STATUS_WORD.test(region)))
  ) {
    throw invalid(operation, vm, status);
  }
  return { name: vm, status: state, sshDest, httpsUrl, region };
}

function parsePools(status: number, text: string): ExeDevPool[] {
  const body = parseJson(text);
  commandFailure("listPools", TEAM, status, body);
  const entries = Array.isArray(body) ? body : isRecord(body) ? body["pools"] : undefined;
  if (!Array.isArray(entries) || !entries.every(isRecord)) throw invalid("listPools", TEAM, status);
  return entries.map((entry) => {
    const name = entry["name"] ?? entry["pool_name"] ?? entry["pool"];
    const region = entry["region"] ?? null;
    const state = entry["status"] ?? entry["state"] ?? null;
    if (!isExeDevPoolName(name) || !isLabel(region) || !isLabel(state))
      throw invalid("listPools", TEAM, status);
    return { name, region, status: state };
  });
}

function isLabel(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && LABEL.test(value));
}

async function parseExec(
  vm: string,
  status: number,
  contentType: string | null,
  text: string,
  readToken: () => Promise<string | null>,
  log: ExeDevOptions["log"],
): Promise<VmExecResult> {
  const body = parseJson(text);
  if (
    isRecord(body) &&
    typeof body["error"] === "string" &&
    !("stdout" in body || "stderr" in body || "exit_code" in body)
  ) {
    const error = body["error"];
    const token = await readToken();
    const code = body["code"];
    const label =
      typeof code === "string" && KEY.test(code) && (!token?.trim() || !code.includes(token.trim()))
        ? `, ${code}`
        : "";
    throw new VmProviderError(
      "execVm",
      codeFor(status, error),
      `exe.dev refused execVm on ${vm} (HTTP ${status}${label}): ${exeDevSaid(error, token)}`,
      status,
      error,
    );
  }
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let exitCode: number | null = null;
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const unexpected = (reason: string): VmProviderError => {
    log?.(execShape(vm, status, contentType, lines));
    return new VmProviderError(
      "execVm",
      "invalid_response",
      `exe.dev execVm for ${vm}: ${reason}`,
      status,
    );
  };
  for (const [index, raw] of lines.entries()) {
    const at = `line ${index + 1} of ${lines.length}`;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (exitCode !== null) throw unexpected(`${at} follows the exit status.`);
    const record = parseJson(line);
    if (record === undefined) throw unexpected(`${at} is not JSON.`);
    if (!isRecord(record)) throw unexpected(`${at} is not a JSON object.`);
    const keys = Object.keys(record);
    if (keys.length !== 1)
      throw unexpected(`${at} has ${keys.length} keys (${keyList(keys)}) instead of one.`);
    const [key] = keys;
    const value = record[key ?? ""];
    if (key === "stdout" || key === "stderr") {
      if (typeof value !== "string" || !BASE64.test(value))
        throw unexpected(`${at} has ${key} that is not base64.`);
      (key === "stdout" ? stdout : stderr).push(Buffer.from(value, "base64"));
    } else if (key === "exit_code") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 255)
        throw unexpected(`${at} has an exit_code that is not 0 to 255.`);
      exitCode = value;
    } else if (key === "error") {
      if (typeof value !== "string" || index !== lines.length - 1)
        throw unexpected(`${at} is an error before the end of the stream.`);
      throw new VmProviderError(
        "execVm",
        codeFor(status, value),
        `exe.dev execVm on ${vm} ended without an exit status: ${exeDevSaid(value, await readToken())}`,
        status,
        value,
      );
    } else {
      throw unexpected(`${at} has the unknown key ${keyList(keys)}.`);
    }
  }
  if (exitCode === null) {
    throw unexpected(
      lines.length === 0
        ? "the response was empty, with no exit status."
        : `the response was cut off before the exit status, after ${lines.length} lines.`,
    );
  }
  return {
    exitCode,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}

const KEY = /^[A-Za-z0-9_]{1,32}$/;
const TOKEN_LIKE = /[A-Za-z0-9+/=_.~-]{16,}/g;
const SHAPE_LINES = 20;

function keyList(keys: readonly string[]): string {
  return keys.map((key) => (KEY.test(key) ? key : "?")).join(", ");
}

function execShape(
  vm: string,
  status: number,
  contentType: string | null,
  lines: readonly string[],
): string {
  const shapes = lines.slice(0, SHAPE_LINES).map((raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const head = line
        .slice(0, 80)
        .replace(TOKEN_LIKE, "[redacted]")
        .replace(/[^\x20-\x7e]/g, "?")
        .replaceAll('"', "'");
      return `[text length=${line.length} head="${head}"]`;
    }
    if (isRecord(parsed)) return `[${keyList(Object.keys(parsed))}]`;
    return `[${Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed}]`;
  });
  if (lines.length > SHAPE_LINES) shapes.push(`[${lines.length - SHAPE_LINES} more]`);
  const type = (contentType ?? "none").slice(0, 80).replace(/[^\w.+/=;-]/g, "?");
  return `exe.dev execVm unexpected response vm=${vm} status=${status} content_type=${type} lines=${lines.length} shape=${shapes.join(" ") || "[]"}`;
}

function commandFailure(operation: VmOperation, vm: string, status: number, body: unknown): void {
  if (!isRecord(body) || !("error" in body)) return;
  const error = body["error"];
  if (typeof error !== "string") throw invalid(operation, vm, status);
  const code = codeFor(status, error);
  throw new VmProviderError(
    operation,
    code,
    `exe.dev ${operation} for ${vm} was refused (${code}).`,
    status,
    error,
  );
}

function invalid(operation: VmOperation, vm: string, status: number): VmProviderError {
  return new VmProviderError(
    operation,
    "invalid_response",
    `exe.dev ${operation} for ${vm}: the response did not have the expected shape.`,
    status,
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDest(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._+@-]{1,255}$/.test(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}
