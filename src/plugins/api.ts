// The built-in plugin contract contains only data types and the definition helper.
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_KINDS = ["stage", "vm-provider", "issue-provider"] as const;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | Readonly<{ [key: string]: JsonValue }>;

export type PluginDefinition = Readonly<{
  kind: (typeof PLUGIN_KINDS)[number];
  name: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  implementationVersion: string;
  needs: readonly string[];
  configSchema: boolean | Readonly<Record<string, JsonValue>>;
}>;

export function definePlugin<const T extends PluginDefinition>(definition: T): T {
  return definition;
}

// VM adapters describe provider operations, not scheduling, storage, or enrollment.
export type VmCreateSpec = Readonly<{
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  standalone?: true;
  snapshot?: string;
  // Host-generated first-boot data; never taken from repository settings.
  startupData?: string;
  // Optional trusted runner release image selected by the host, not the repository.
  runnerImage?: string;
}>;

export type ProviderVmRef = Readonly<{ name: string; id: string }>;
export type ProviderVmState =
  | "running"
  | "starting"
  | "stopped"
  | "paused"
  | "stopping"
  | "error"
  | "unknown"
  | "missing";
export type VmExecResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>;

export type VmLifecycleStage =
  | "allocating"
  | "securing_network"
  | "booting"
  | "installing_packages"
  | "installing_runner"
  | "waiting_for_runner"
  | "sleeping"
  | "waking"
  | "removing";

export type VmLifecycleFailureCode =
  | "provider_unavailable"
  | "network_policy"
  | "install_failed"
  | "timed_out";

export type VmLifecycleEvent =
  | { stage: VmLifecycleStage }
  | { stage: "failed"; code: VmLifecycleFailureCode };

export interface VmLifecycleReporter {
  report(event: VmLifecycleEvent): Promise<void>;
}

export interface VmAdapter {
  // The host chooses both values. After an uncertain create, look up that same name.
  create(
    name: string,
    spec: VmCreateSpec,
    operationId: string,
    reporter?: VmLifecycleReporter,
  ): Promise<ProviderVmRef>;
  status(name: string): Promise<ProviderVmState>;
  delete(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
  // Apply or verify the provider's inbound firewall. Failure must block readiness.
  closeInbound?(name: string): Promise<void>;
  sleep?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  exec?(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
}

/** Provider owns setup; the host keeps the claim, enrollment secret and ready decision. */
export type VmRemoteInstallStatus = "started" | "running" | "succeeded" | "failed";

export type VmRemoteInstall = Readonly<{
  reporter?: VmLifecycleReporter;
  name: string;
  deadlineAt: number;
  now(): number;
  wait(ms: number): Promise<void>;
  assertCurrent(): Promise<void>;
  /** Shared, pinned installer bound by the host to this VM and claim. */
  begin(): Promise<VmRemoteInstallStatus>;
  inspect(): Promise<VmRemoteInstallStatus>;
}>;

export type VmRunnerBootstrap =
  | Readonly<{
      kind: "remote-exec";
      install(context: VmRemoteInstall): Promise<void>;
    }>
  | Readonly<{
      kind: "first-boot";
      plan(): Readonly<{ image: string; startPoweredOff: true }>;
      render(context: VmFirstBootContext): string;
    }>;

export type VmFirstBootContext = Readonly<{
  name: string;
  operationId: string;
  runnerVersion: string;
  generation: number;
  enrollment: Readonly<{ token: string; expiresAt: number }>;
}>;

export type VmSettingsDescription = Readonly<{
  scope: "workspace" | "installation";
  restartRequired: boolean;
  fields: readonly Readonly<{
    id: string;
    label: string;
    type: "boolean" | "text" | "password";
    help?: string;
    required?: boolean;
    pattern?: string;
    choices?: readonly Readonly<{ value: string; label: string }>[];
  }>[];
}>;
