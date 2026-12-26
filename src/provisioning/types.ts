export type ProvisioningOperation =
  | "createVm"
  | "deleteVm"
  | "pauseVm"
  | "execVm"
  | "getVm"
  | "listVms"
  | "listPools"
  | "adoptVm"
  | "stopVm"
  | "resumeVm"
  | "closeInbound"
  | "saveSnapshot"
  | "readSnapshots"
  | "deleteSnapshot";

export type ProvisioningErrorCode =
  | "invalid_name"
  | "invalid_command"
  | "no_token"
  | "timeout"
  | "invalid_response"
  | "unauthorized"
  | "conflict"
  | "name_unavailable"
  | "missing"
  | "rate_limited"
  | "unknown";

export class ProvisioningError extends Error {
  readonly operation: ProvisioningOperation;
  readonly code: ProvisioningErrorCode;
  readonly status: number | null;
  readonly detail: string | null;
  readonly retryAfterMs: number | null;

  constructor(
    operation: ProvisioningOperation,
    code: ProvisioningErrorCode,
    message: string,
    status: number | null = null,
    detail: string | null = null,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ProvisioningError";
    this.operation = operation;
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isProvisioningError(value: unknown): value is ProvisioningError {
  return value instanceof ProvisioningError;
}

export type ExeDevCreatedVm = {
  name: string;
  sshDest: string;
  httpsUrl: string;
};

export type ExeDevVm = ExeDevCreatedVm & {
  status: string;
  region: string | null;
};

export type ExeDevExecResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type ExeDevExecOptions = {
  timeoutMs?: number;
};

export type ExeDevDeleteResult = "deleted" | "missing";

export type ExeDevVmSize = {
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  pool?: string;
  standalone?: true;
};

export type ExeDevPool = {
  name: string;
  region: string | null;
  status: string | null;
};

export type VmProviderId = "exe-dev" | "boat";

export type VmState =
  | "running"
  | "starting"
  | "stopped"
  | "paused"
  | "stopping"
  | "error"
  | "unknown";

export type VmCreateRequest = { key: string; from?: string; ttlSeconds?: number };

export type CreatedVm = { name: string; id: string };

export type ProviderVm = { name: string; status: string; state: VmState };

export type VmProvider = {
  id: VmProviderId;
  createVm(name: string, size?: ExeDevVmSize, request?: VmCreateRequest): Promise<CreatedVm>;
  deleteVm(name: string): Promise<ExeDevDeleteResult>;
  execVm(name: string, command: string, options?: ExeDevExecOptions): Promise<ExeDevExecResult>;
  getVm(name: string): Promise<ProviderVm>;
  closeInbound?(name: string): Promise<void>;
};

export type BoatProvider = VmProvider & {
  stopVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  closeInbound(name: string): Promise<void>;
  verifyInbound?(name: string): Promise<void>;
};

export type ExeDev = Omit<VmProvider, "createVm" | "getVm"> & {
  createVm(
    name: string,
    size?: ExeDevVmSize,
    request?: Partial<VmCreateRequest> & { image?: string },
  ): Promise<ExeDevCreatedVm & CreatedVm>;
  getVm(name: string): Promise<ExeDevVm & ProviderVm>;
  verifyInbound?(name: string): Promise<void>;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  listVms(): Promise<ExeDevVm[]>;
  listPools(): Promise<ExeDevPool[]>;
  adoptVm(name: string, pool: string): Promise<void>;
};

export function exeDevVmState(status: string): VmState {
  if (status === "running") return "running";
  if (status === "paused" || status === "stopped") return status;
  return "unknown";
}
