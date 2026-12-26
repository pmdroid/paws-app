export {
  isVmProviderError as isProvisioningError,
  VmProviderError as ProvisioningError,
} from "../plugins";
export type {
  VmErrorCode as ProvisioningErrorCode,
  VmOperation as ProvisioningOperation,
} from "../plugins";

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
