export {
  isVmProviderError as isProvisioningError,
  VmProviderError as ProvisioningError,
} from "../plugins";
import type { VmExecResult } from "../plugins";
export type {
  VmExecResult,
  VmErrorCode as ProvisioningErrorCode,
  VmOperation as ProvisioningOperation,
} from "../plugins";

export type VmTokenReader = () => string | null | Promise<string | null>;

export type VmExecOptions = {
  timeoutMs?: number;
};

export type VmDeleteResult = "deleted" | "missing";

export type RequestedVmSize = {
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  pool?: string;
  standalone?: true;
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
  createVm(name: string, size?: RequestedVmSize, request?: VmCreateRequest): Promise<CreatedVm>;
  deleteVm(name: string): Promise<VmDeleteResult>;
  execVm(name: string, command: string, options?: VmExecOptions): Promise<VmExecResult>;
  getVm(name: string): Promise<ProviderVm>;
  closeInbound?(name: string): Promise<void>;
};

export type BoatProvider = VmProvider & {
  stopVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  closeInbound(name: string): Promise<void>;
  verifyInbound?(name: string): Promise<void>;
};
