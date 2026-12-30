import type { JsonValue, PluginActions, PluginDefinition } from "./api";

/* Invariant: What Paws passes to a network package's default export, in the host process. */
export type NetworkPluginHost = Readonly<{
  // Invariant: Read it for each request and don't keep it. An admin can replace it at any time.
  readSecret(id: string): Promise<string | null>;
  settings(): Promise<Readonly<Record<string, JsonValue>>>;
}>;

export type NetworkMachine = Readonly<{
  vmId: string;
  name: string;
  provider: string;
  previewTag?: string | null;
}>;

export type NetworkPlugin = Readonly<{
  definition: PluginDefinition & Readonly<{ kind: "network" }>;
  acceptsSecret?(slot: string, value: string): boolean;
  check?(signal: AbortSignal): Promise<NetworkCheck | null>;
  join?: NetworkJoin;
  forgetMachine?(machine: NetworkMachine, signal?: AbortSignal): Promise<number>;
  addresses?: NetworkAddresses;
  // Invariant: Reports how the computer that runs Paws is on this network and changes nothing there. Paws serves the runners of VMs elsewhere on that address over plain HTTP, so offer it only when the network encrypts its own traffic.
  computer?(host: NetworkComputerHost): Promise<NetworkComputer>;
  // Why: Previews run on the runner, which has no host secrets, so this gets its own host there.
  preview?(runner: NetworkRunnerHost): NetworkPreview;
}> &
  Partial<PluginActions>;

export type NetworkCheck = Readonly<{
  state: "working" | "limited" | "rejected" | "unreachable";
  message: string;
  facts: readonly Readonly<{ name: string; text: string; level: "ok" | "warn" | "error" }>[];
}>;

export type NetworkJoin = Readonly<{
  configured(): Promise<boolean>;
  release?: Readonly<
    Record<"amd64" | "arm64", Readonly<{ version: string; sha256: string; url: string }>>
  >;
  // Security: Paws sends this only encrypted to the VM's own key and deletes it after the join.
  credential(machine: NetworkMachine, signal?: AbortSignal): Promise<string | null>;
  probe?: Readonly<{
    command: string;
    parse(output: string): { member: boolean; version: string };
  }>;
  install?(platform: "amd64" | "arm64"): NetworkStep;
  steps(machine: NetworkMachine, context: NetworkJoinContext): readonly NetworkStep[];
  classifyFailure(output: string): "rejected" | "unapproved" | null;
  // Invariant: VMs made from an image must not share a network identity.
  sealCommands(): readonly string[];
}>;

export type NetworkJoinContext = Readonly<{
  secretFile: string;
  controlPlaneUrl: string;
  quote(value: string): string;
}>;

export type NetworkStep = Readonly<{
  name: string;
  command: string;
  timeoutMs: number;
  detached?: boolean;
  // Invariant: Paws deletes secretFile after the step that uses it, on success or failure.
  usesSecret?: boolean;
  // Invariant: Skip unless the VM comes from this provider, such as the exe.dev resolver setup.
  onlyProvider?: string;
  // Invariant: Run only when the probe says the VM is not on the network yet, so a member costs no key.
  joinOnly?: boolean;
  memberAfter?(output: string): boolean;
}>;

export type NetworkAddresses = Readonly<{
  hosts: readonly string[];
  ranges: readonly string[];
  label: string;
}>;

/* Invariant: What Paws passes to `computer`. Never a shell. `code` is 127 when the program is missing and 124 when it took longer than 10 seconds. */
export type NetworkComputerHost = Readonly<{ run: NetworkRunnerHost["run"] }>;

/* Invariant: `name` is a host name the network resolves on every member, `address` the IP address it stands for on this computer. Paws shows `message` to people, so it holds no command output. */
export type NetworkComputer =
  | Readonly<{ ok: true; name: string; address: string }>
  | Readonly<{ ok: false; message: string }>;

/* Invariant: What the runner passes to `preview`. Only the plugin's own binaries, never a shell. */
export type NetworkRunnerHost = Readonly<{
  freePort(slot: number, used?: readonly number[]): Promise<number | null>;
  run(
    binary: string,
    args: readonly string[],
  ): Promise<Readonly<{ code: number; stdout: string; stderr: string }>>;
}>;

export type NetworkPreview = Readonly<{
  expose(
    input: Readonly<{
      service: string;
      port: number;
      path?: string;
      expose?: "node_port" | "service";
      slot?: number;
    }>,
  ): Promise<Readonly<{ url: string }>>;
  stop(service: string): Promise<void>;
}>;
