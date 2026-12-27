import type {
  ProviderVmState,
  VmCreateSpec,
  VmExecResult,
  VmOperation,
} from "../../../src/plugins/api";

type VmState = Exclude<ProviderVmState, "missing">;

export type ExeDevCreatedVm = {
  name: string;
  sshDest: string;
  httpsUrl: string;
};

export type ExeDevVm = ExeDevCreatedVm & {
  status: string;
  region: string | null;
};

export type ExeDevPool = {
  name: string;
  region: string | null;
  status: string | null;
};

export type ExeDevVmSize = Pick<
  VmCreateSpec,
  "cpu" | "memoryGb" | "diskGb" | "image" | "standalone"
> & { pool?: string };

export type ExeDev = {
  id: "exe-dev";
  createVm(
    name: string,
    size?: ExeDevVmSize,
    request?: { key?: string; image?: string },
  ): Promise<ExeDevCreatedVm & { id: string }>;
  getVm(name: string): Promise<ExeDevVm & { state: VmState }>;
  checkSharingAllowed?(name: string, operation?: "createVm" | "resumeVm"): Promise<void>;
  verifyInbound?(name: string): Promise<void>;
  deleteVm(name: string): Promise<"deleted" | "missing">;
  execVm(name: string, command: string, options?: { timeoutMs?: number }): Promise<VmExecResult>;
  pauseVm(name: string): Promise<void>;
  resumeVm(name: string): Promise<void>;
  listVms(): Promise<ExeDevVm[]>;
  listPools(): Promise<ExeDevPool[]>;
  adoptVm(name: string, pool: string): Promise<void>;
};

export type ExeDevOperation = Exclude<
  VmOperation,
  "stopVm" | "saveSnapshot" | "readSnapshots" | "deleteSnapshot"
>;

export function exeDevVmState(status: string): VmState {
  if (status === "running") return "running";
  if (status === "paused" || status === "stopped") return status;
  return "unknown";
}
