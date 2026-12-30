import {
  isVmProviderError,
  VmProviderError,
  type ProviderVmState,
  type VmCreateSpec,
  type VmErrorCode,
  type VmOperation,
} from "../../../src/plugins/api";
import { abortable, readCapped } from "./response";
import type { BoatTransport } from "./plugin";

type VmState = Exclude<ProviderVmState, "missing">;
type BoatFetch = (url: string, init: RequestInit) => Promise<Response>;
type BoatTokenReader = () => string | null | Promise<string | null>;
type Caught = (error: unknown, where: string) => void;

export const BOAT_ENDPOINT = "https://boat.dev/api/v1";

export type BoatOptions = {
  readToken: BoatTokenReader;
  lookup: (name: string) => string | null | Promise<string | null>;
  fetch?: BoatFetch;
  timeoutMs?: Partial<Record<BoatOperation, number>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  caught?: Caught;
};

type BoatOperation = Extract<
  VmOperation,
  | "createVm"
  | "deleteVm"
  | "execVm"
  | "getVm"
  | "listVms"
  | "stopVm"
  | "resumeVm"
  | "closeInbound"
  | "saveSnapshot"
  | "readSnapshots"
  | "deleteSnapshot"
>;

const TIMEOUT_MS: Readonly<Record<BoatOperation, number>> = {
  createVm: 120_000,
  deleteVm: 60_000,
  getVm: 15_000,
  execVm: 75_000,
  listVms: 10_000,
  stopVm: 30_000,
  resumeVm: 60_000,
  closeInbound: 15_000,
  saveSnapshot: 30_000,
  readSnapshots: 15_000,
  deleteSnapshot: 30_000,
};

const INBOUND_POLL_MS = 5_000;
const INBOUND_WAIT_MS = 60_000;

const SIZES = [
  [2, 4, "small"],
  [4, 8, "default"],
  [8, 16, "large"],
  [16, 32, "xlarge"],
] as const;

const TOKEN = /^[A-Za-z0-9._~+/=-]+$/;
const SANDBOX_ID = /^bx_[A-Za-z0-9]{1,64}$/;
const SNAPSHOT = /^(?:bsh_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const SAVED_SNAPSHOT = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STATE_WORD = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_DETAIL = 300;
const AUTO_STOP_REFUSED =
  "boat's plan does not allow turning auto-stop off; a runner VM needs that.";

function boatVmState(state: string): VmState {
  if (["ready", "idle", "running"].includes(state)) return "running";
  if (["init", "provisioning", "provisioned", "cloning"].includes(state)) return "starting";
  if (state === "archiving") return "stopping";
  if (state === "archived") return "stopped";
  return state === "error" || state === "cancelled" ? "error" : "unknown";
}

function boatSandboxType(size: Pick<VmCreateSpec, "cpu" | "memoryGb"> | undefined): string {
  const { cpu, memoryGb } = size ?? {};
  if (cpu === undefined && memoryGb === undefined) return "default";
  const match = SIZES.find(([c, m]) => c === cpu && m === memoryGb);
  if (match !== undefined) return match[2];
  const sizes = SIZES.map(([c, m]) => `${c}/${m}`);
  const asked =
    cpu === undefined
      ? `${memoryGb} GB size without cpu`
      : memoryGb === undefined
        ? `${cpu} vCPU size without memory_gb`
        : `${cpu} vCPU / ${memoryGb} GB size`;
  throw new VmProviderError(
    "createVm",
    "unknown",
    `boat has no ${asked}. Use ${sizes.slice(0, -1).join(", ")} or ${sizes.at(-1)}.`,
  );
}

const VM_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_COMMAND_BYTES = 64 * 1024;

function assertVmName(operation: VmOperation, name: string): string {
  if (VM_NAME.test(name)) return name;
  throw new VmProviderError(
    operation,
    "invalid_name",
    `boat ${operation}: VM name must be 1 to 63 lowercase letters, digits or inner hyphens.`,
  );
}

function assertCommand(command: string): string {
  if (
    command.trim().length > 0 &&
    !command.includes("\0") &&
    Buffer.byteLength(command) <= MAX_COMMAND_BYTES
  )
    return command;
  throw new VmProviderError(
    "execVm",
    "invalid_command",
    `boat execVm: command must be non-empty, at most ${MAX_COMMAND_BYTES} bytes, and free of NUL bytes.`,
  );
}

export function createBoat(options: BoatOptions): BoatTransport & { id: "boat" } {
  const fetcher: BoatFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeout = { ...TIMEOUT_MS, ...options.timeoutMs };
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const caught: Caught = options.caught ?? (() => {});

  async function call(
    operation: BoatOperation,
    vm: string,
    request: { method: string; path: string; body?: unknown; headers?: Record<string, string> },
    timeoutMs: number,
  ): Promise<{ status: number; body: unknown }> {
    const token = await bearer(operation, options.readToken, caught);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await abortable(
        fetcher(`${BOAT_ENDPOINT}${request.path}`, {
          method: request.method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
            "User-Agent": "paws",
            ...request.headers,
          },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          redirect: "error",
          signal: controller.signal,
        }),
        controller.signal,
      );
      const limit = operation === "execVm" ? 16 * 1024 * 1024 : 64 * 1024;
      const text = await readCapped(response, limit, controller.signal);
      if (text === null)
        throw new VmProviderError(
          operation,
          response.ok ? "invalid_response" : codeFor(response.status),
          `boat ${operation} for ${vm}: response is larger than ${limit} bytes.`,
          response.status,
        );
      const body = parseJson(text, caught);
      if (!response.ok)
        throw httpError(operation, vm, response.status, body, token, response.headers);
      return { status: response.status, body };
    } catch (error) {
      if (isVmProviderError(error)) throw error;
      if (controller.signal.aborted)
        throw new VmProviderError(
          operation,
          "timeout",
          `boat ${operation} for ${vm} did not finish within ${timeoutMs} ms.`,
        );
      throw new VmProviderError(
        operation,
        "unknown",
        `boat ${operation} for ${vm}: the request failed before a response arrived.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function sandbox(operation: BoatOperation, vm: string): Promise<string> {
    let id: string | null;
    try {
      id = await options.lookup(vm);
    } catch (error) {
      caught(error, "boat.lookup");
      throw new VmProviderError(
        operation,
        "unknown",
        `boat ${operation} for ${vm}: Paws could not read the VM's boat id.`,
      );
    }
    if (id === null)
      throw new VmProviderError(
        operation,
        "missing",
        `boat ${operation} for ${vm}: Paws holds no boat id for it.`,
      );
    if (!SANDBOX_ID.test(id))
      throw new VmProviderError(
        operation,
        "invalid_name",
        `boat ${operation} for ${vm}: the stored boat id is not a sandbox id.`,
      );
    return id;
  }

  return {
    id: "boat",

    async createVm(name, size, request) {
      const vm = assertVmName("createVm", name);
      const from = request?.from;
      if (from !== undefined && !SNAPSHOT.test(from))
        throw new VmProviderError(
          "createVm",
          "invalid_name",
          `boat createVm for ${vm}: the snapshot name is not a boat snapshot name.`,
        );
      const type = from !== undefined && size === undefined ? undefined : boatSandboxType(size);
      try {
        const { status, body } = await call(
          "createVm",
          vm,
          {
            method: "POST",
            path: "/sandboxes",
            body: {
              name: vm,
              ...(type === undefined ? {} : { type }),
              ...(from === undefined ? {} : { from }),
              ttlSeconds: request?.ttlSeconds ?? null,
              labels: { paws: "runner" },
              network: { inbound: "boat-only", inboundAllow: [] },
            },
            ...(request === undefined ? {} : { headers: { "Idempotency-Key": request.key } }),
          },
          timeout.createVm,
        );
        const created = record(record(body)?.["sandbox"]);
        const id = created?.["id"];
        if (typeof id !== "string" || !SANDBOX_ID.test(id)) throw invalid("createVm", vm, status);
        return { name: vm, id };
      } catch (error) {
        if (!isVmProviderError(error) || !error.detail?.startsWith(AUTO_STOP_CODE)) throw error;
        throw new VmProviderError(
          "createVm",
          error.code,
          AUTO_STOP_REFUSED,
          error.status,
          error.detail,
        );
      }
    },

    async getVm(name) {
      const vm = assertVmName("getVm", name);
      const id = await sandbox("getVm", vm);
      const { status, body } = await call(
        "getVm",
        vm,
        { method: "GET", path: `/sandboxes/${id}` },
        timeout.getVm,
      );
      const state = record(record(body)?.["sandbox"])?.["state"];
      if (typeof state !== "string" || !STATE_WORD.test(state)) throw invalid("getVm", vm, status);
      return { name: vm, status: state, state: boatVmState(state) };
    },

    async execVm(name, command, execOptions = {}) {
      const vm = assertVmName("execVm", name);
      const line = assertCommand(command);
      const id = await sandbox("execVm", vm);
      const requested = execOptions.timeoutMs;
      const seconds =
        requested !== undefined && Number.isFinite(requested) && requested > 0
          ? Math.min(600, Math.max(1, Math.ceil(requested / 1000)))
          : 30;
      const { status, body } = await call(
        "execVm",
        vm,
        {
          method: "POST",
          path: `/sandboxes/${id}/commands`,
          body: { command: line, timeoutSeconds: seconds },
        },
        seconds * 1000 + timeout.execVm,
      );
      const result = record(body);
      if (result?.["timedOut"] === true)
        throw new VmProviderError(
          "execVm",
          "timeout",
          `boat execVm on ${vm}: the command did not finish within ${seconds} s.`,
          status,
        );
      const exitCode = result?.["exitCode"];
      const stdout = result?.["stdout"];
      const stderr = result?.["stderr"];
      if (typeof stdout !== "string" || typeof stderr !== "string")
        throw invalid("execVm", vm, status);
      if (exitCode === null)
        throw new VmProviderError(
          "execVm",
          "unknown",
          `boat execVm on ${vm} ended without an exit status.`,
          status,
        );
      if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0)
        throw invalid("execVm", vm, status);
      return { exitCode, stdout, stderr };
    },

    async listVms() {
      const { status, body } = await call(
        "listVms",
        "sandboxes",
        { method: "GET", path: "/sandboxes?limit=200" },
        timeout.listVms,
      );
      const list = record(body)?.["sandboxes"];
      if (!Array.isArray(list)) throw invalid("listVms", "sandboxes", status);
      return list.map((entry: unknown) => {
        const id = record(entry)?.["id"];
        const state = record(entry)?.["state"];
        if (typeof id !== "string" || typeof state !== "string" || !STATE_WORD.test(state))
          throw invalid("listVms", "sandboxes", status);
        return { id, state: boatVmState(state) };
      });
    },

    async stopVm(name) {
      const vm = assertVmName("stopVm", name);
      const id = await sandbox("stopVm", vm);
      await call(
        "stopVm",
        vm,
        { method: "POST", path: `/sandboxes/${id}/stop`, body: {} },
        timeout.stopVm,
      );
    },

    async resumeVm(name) {
      const vm = assertVmName("resumeVm", name);
      const id = await sandbox("resumeVm", vm);
      await call(
        "resumeVm",
        vm,
        { method: "POST", path: `/sandboxes/${id}/resume`, body: {} },
        timeout.resumeVm,
      );
    },

    async verifyInboundPolicy(name, requireEnforced) {
      const vm = assertVmName("closeInbound", name);
      const id = await sandbox("closeInbound", vm);
      const deadline = now() + INBOUND_WAIT_MS;
      for (;;) {
        // Why: Boat omits the actual allowlist unless explicitly requested.
        const { status, body } = await call(
          "closeInbound",
          vm,
          { method: "GET", path: `/sandboxes/${id}/network?include=inboundAllow` },
          Math.max(1, Math.min(timeout.closeInbound, deadline - now())),
        ).catch((error: unknown) => {
          throw inboundError(vm, error, "verify");
        });
        const policy = record(record(body)?.["network"]);
        if (
          policy?.["inbound"] !== "boat-only" ||
          !Array.isArray(policy["inboundAllow"]) ||
          policy["inboundAllow"].length !== 0
        ) {
          throw new VmProviderError(
            "closeInbound",
            "invalid_response",
            `boat did not confirm an empty inbound allowlist for ${vm}.`,
            status,
          );
        }
        if (!requireEnforced || policy["status"] === "enforced") return;
        if (now() + INBOUND_POLL_MS > deadline)
          throw new VmProviderError(
            "closeInbound",
            "timeout",
            `boat did not verify inbound enforcement for ${vm} within 60 s.`,
            status,
          );
        await sleep(INBOUND_POLL_MS);
      }
    },

    async closeInbound(name) {
      const vm = assertVmName("closeInbound", name);
      try {
        const id = await sandbox("closeInbound", vm);
        const deadline = now() + INBOUND_WAIT_MS;
        const network = (method: string) =>
          call(
            "closeInbound",
            vm,
            {
              method,
              path: `/sandboxes/${id}/network`,
              ...(method === "PUT" ? { body: { inbound: "boat-only", inboundAllow: [] } } : {}),
            },
            method === "PUT"
              ? timeout.closeInbound
              : Math.max(1, Math.min(timeout.closeInbound, deadline - now())),
          );
        const policy = (response: { status: number; body: unknown }) => {
          const said = record(record(response.body)?.["network"]);
          if (
            said === null ||
            said["inbound"] !== "boat-only" ||
            (said["inboundAllow"] !== undefined &&
              (!Array.isArray(said["inboundAllow"]) || said["inboundAllow"].length !== 0))
          )
            throw invalid("closeInbound", vm, response.status);
          return said["status"];
        };
        const put = await network("PUT");
        let status = policy(put);
        while (status !== "enforced") {
          if (now() + INBOUND_POLL_MS > deadline)
            throw new VmProviderError(
              "closeInbound",
              "timeout",
              `boat did not enforce the inbound policy for ${vm} within 60 s.`,
            );
          await sleep(INBOUND_POLL_MS);
          status = policy(await network("GET"));
        }
      } catch (error) {
        throw inboundError(vm, error, "close");
      }
    },

    async saveSnapshot(name, snapshot) {
      const vm = assertVmName("saveSnapshot", name);
      const saved = assertSnapshot("saveSnapshot", snapshot);
      const id = await sandbox("saveSnapshot", vm);
      try {
        await call(
          "saveSnapshot",
          vm,
          { method: "POST", path: "/saved-snapshots", body: { sandboxId: id, name: saved } },
          timeout.saveSnapshot,
        );
      } catch (error) {
        if (!hasBoatCode(error, "save_in_progress")) throw error;
        caught(error, "boat.saveSnapshot");
      }
    },

    async snapshotState(snapshot) {
      const saved = assertSnapshot("readSnapshots", snapshot);
      try {
        const { status, body } = await call(
          "readSnapshots",
          saved,
          { method: "GET", path: `/saved-snapshots/${saved}` },
          timeout.readSnapshots,
        );
        const state = record(record(body)?.["snapshot"])?.["status"];
        if (state !== "saving" && state !== "ready" && state !== "failed")
          throw invalid("readSnapshots", saved, status);
        return state;
      } catch (error) {
        if (!isVmProviderError(error) || error.code !== "missing") throw error;
        caught(error, "boat.snapshotState");
        return "missing";
      }
    },

    async listSnapshots(prefix) {
      const start = assertSnapshot("readSnapshots", prefix);
      const { status, body } = await call(
        "readSnapshots",
        start,
        { method: "GET", path: `/saved-snapshots?namePrefix=${start}` },
        timeout.readSnapshots,
      );
      const list = record(body)?.["snapshots"];
      if (!Array.isArray(list)) throw invalid("readSnapshots", start, status);
      return list.map((entry: unknown) => {
        const name = record(entry)?.["name"];
        const created = record(entry)?.["createdAt"];
        const createdAt = typeof created === "string" ? Date.parse(created) : Number.NaN;
        if (typeof name !== "string" || !SAVED_SNAPSHOT.test(name) || Number.isNaN(createdAt))
          throw invalid("readSnapshots", start, status);
        return { name, createdAt };
      });
    },

    async deleteSnapshot(snapshot) {
      const saved = assertSnapshot("deleteSnapshot", snapshot);
      try {
        await call(
          "deleteSnapshot",
          saved,
          { method: "DELETE", path: `/saved-snapshots/${saved}` },
          timeout.deleteSnapshot,
        );
      } catch (error) {
        if (!isVmProviderError(error) || error.code !== "missing") throw error;
        caught(error, "boat.deleteSnapshot");
      }
    },

    async deleteVm(name) {
      const vm = assertVmName("deleteVm", name);
      let id: string;
      try {
        id = await sandbox("deleteVm", vm);
        await call(
          "deleteVm",
          vm,
          { method: "DELETE", path: `/sandboxes/${id}`, headers: { "X-Ascii-Confirm-Delete": id } },
          timeout.deleteVm,
        );
      } catch (error) {
        if (isVmProviderError(error) && error.code === "missing") {
          caught(error, "boat.deleteVm");
          return "missing";
        }
        throw error;
      }
      return "deleted";
    },
  };
}

const AUTO_STOP_CODE = "trial_auto_stop_required";

export function hasBoatCode(error: unknown, code: string): boolean {
  return isVmProviderError(error) && error.detail?.split(":")[0] === code;
}

function assertSnapshot(operation: VmOperation, name: string): string {
  if (SAVED_SNAPSHOT.test(name)) return name;
  throw new VmProviderError(
    operation,
    "invalid_name",
    `boat ${operation}: the snapshot name is not a boat snapshot name.`,
  );
}

function inboundError(vm: string, error: unknown, action: "close" | "verify"): unknown {
  if (!isVmProviderError(error)) return error;
  const boatCode = error.detail?.split(":")[0] ?? null;
  const said = boatCode === null ? "" : ` (${boatCode})`;
  const refused =
    boatCode === "plan_required"
      ? "the plan has no network controls"
      : error.status === 401
        ? `the boat key is missing, invalid or expired${said}`
        : error.status === 403
          ? action === "verify"
            ? `the boat key may lack permission to read the network policy${said}`
            : `the boat key may lack network.write${said}`
          : null;
  return new VmProviderError(
    "closeInbound",
    error.code,
    refused === null
      ? `boat could not ${action} inbound access for ${vm}: ${error.message}`
      : `boat refused to ${action} inbound access for ${vm}: ${refused}.`,
    error.status,
    error.detail,
    error.retryAfterMs,
  );
}

async function bearer(
  operation: VmOperation,
  read: BoatTokenReader,
  caught: Caught,
): Promise<string> {
  let token: string | null;
  try {
    token = await read();
  } catch (error) {
    caught(error, "boat.bearer.read");
    token = null;
  }
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (trimmed.length === 0 || !TOKEN.test(trimmed))
    throw new VmProviderError(
      operation,
      "no_token",
      `boat ${operation}: the boat key is missing or unreadable. An admin can save it on the Boat page under Workspace › Plugins.`,
    );
  return trimmed;
}

function codeFor(status: number): VmErrorCode {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "missing";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  return "unknown";
}

function httpError(
  operation: VmOperation,
  vm: string,
  status: number,
  body: unknown,
  token: string,
  headers: Headers,
): VmProviderError {
  const code = codeFor(status);
  const said = record(body);
  const boatCode = typeof said?.["code"] === "string" ? said["code"] : null;
  const message = typeof said?.["message"] === "string" ? said["message"] : null;
  const text = [boatCode, message].filter((part) => part !== null).join(": ");
  return new VmProviderError(
    operation,
    code,
    `boat ${operation} for ${vm} failed with HTTP ${status} (${code}).`,
    status,
    text.length === 0 ? null : clean(text, token),
    retryAfter(headers.get("retry-after"), said),
  );
}

function retryAfter(header: string | null, body: Record<string, unknown> | null): number | null {
  const candidates = [header, body?.["retryAfterSeconds"], body?.["retryAfter"]];
  for (const value of candidates) {
    const seconds =
      typeof value === "string" && /^\d{1,6}$/.test(value.trim()) ? Number(value) : value;
    if (
      typeof seconds === "number" &&
      Number.isFinite(seconds) &&
      seconds >= 0 &&
      seconds <= 86_400
    )
      return Math.ceil(seconds * 1000);
  }
  return null;
}

function clean(text: string, token: string): string {
  const said = Array.from(text.replaceAll(token, "[redacted]"), (char) =>
    char < " " || char === "\u007f" ? " " : char,
  )
    .join("")
    .trim();
  return said.length > MAX_DETAIL ? `${said.slice(0, MAX_DETAIL - 1)}…` : said;
}

function invalid(operation: VmOperation, vm: string, status: number): VmProviderError {
  return new VmProviderError(
    operation,
    "invalid_response",
    `boat ${operation} for ${vm}: the response did not have the expected shape.`,
    status,
  );
}

function parseJson(text: string, caught: Caught): unknown {
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    caught(error, "boat.parseJson");
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
