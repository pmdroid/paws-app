import type { MemberVmSize } from "../config";
import {
  createExeDevBootstrap,
  isTailnetUrl,
  PINNED_MISE,
  PINNED_TAILSCALE,
  type ExeDevBootstrap,
  type VmProvider,
  type VmProviderId,
} from "../provisioning";
import { providerFor, type MemberVmProvisioning, type MintEnrollment } from "./job";

export type MemberVmRunnerControl = {
  port?: number;
  serverVersion: string | null;
  mintEnrollment: MintEnrollment;
};

export type MemberVmProvisioningSource = {
  installer: () => string | null;
  publicUrl: string | null;
  runnerUrl?: string | null;
  serverCa?: string | null;
  runnerControl: () => Promise<MemberVmRunnerControl | null | undefined>;
  latestRelease: () => Promise<string | null>;
  /** Reads the `tailscale-authkey` key. Absent or null: the VM joins no tailnet. */
  tailscaleAuthKey?: () => string | null;
  exeDev: VmProvider;
  providers?: readonly VmProvider[];
  sizes?: Partial<Record<VmProviderId, MemberVmSize>>;
  requireInboundBeforeBootstrap?: ReadonlySet<VmProviderId>;
  // Each operation stays resumable; the member-VM job still persists progress between polls.
  guardBootstrap?: <T>(
    provider: VmProviderId,
    name: string,
    action: () => Promise<T>,
  ) => Promise<T>;
  /** Replaces the bootstrap built from the release and installer. Tests pass the fake. */
  bootstrap?: ExeDevBootstrap;
};

export function createMemberVmProvisioning(
  source: MemberVmProvisioningSource,
): (provider: VmProviderId) => Promise<MemberVmProvisioning> {
  return async (id) => {
    const provider = providerFor([source.exeDev, ...(source.providers ?? [])], id);
    if (source.publicUrl === null)
      throw new Error("Create VM needs PAWS_PUBLIC_URL so the VM can reach this Paws.");
    const authKey = source.tailscaleAuthKey ?? (() => null);
    const tailnetUrl = isTailnetUrl(source.publicUrl)
      ? "PAWS_PUBLIC_URL"
      : isTailnetUrl(source.runnerUrl ?? null)
        ? "PAWS_RUNNER_URL"
        : null;
    if (tailnetUrl !== null && authKey() === null)
      throw new Error(
        `Create VM needs a Tailscale auth key: ${tailnetUrl} is on a tailnet (.ts.net), so the VM must join it to reach this Paws. Save the key on Workspace › Runner VMs.`,
      );
    const control = await source.runnerControl();
    if (!control) throw new Error("Create VM needs runner control to be configured.");
    const size = source.sizes?.[id];
    const guard = <T>(name: string, action: () => Promise<T>) =>
      source.guardBootstrap ? source.guardBootstrap(id, name, action) : action();
    const vm = {
      provider,
      mintEnrollment: (member, input) =>
        guard(input.name, async () => control.mintEnrollment(member, input)),
      ...(size && { size }),
      requireInboundBeforeBootstrap: source.requireInboundBeforeBootstrap?.has(id) ?? false,
    } satisfies Omit<MemberVmProvisioning, "bootstrap">;
    const guarded = (bootstrap: ExeDevBootstrap): ExeDevBootstrap => {
      if (!source.guardBootstrap) return bootstrap;
      return {
        ...bootstrap,
        startInstall: (name, token) => guard(name, () => bootstrap.startInstall(name, token)),
        installStatus: (name, mode) => guard(name, () => bootstrap.installStatus(name, mode)),
        stageToken: (name, token) => guard(name, () => bootstrap.stageToken(name, token)),
        joinTailnet: (name) => guard(name, () => bootstrap.joinTailnet(name)),
        enroll: (name) => guard(name, () => bootstrap.enroll(name)),
        resetIdentity: (name) => guard(name, () => bootstrap.resetIdentity(name)),
        startRunner: (name, mode) => guard(name, () => bootstrap.startRunner(name, mode)),
      };
    };
    if (source.bootstrap)
      return {
        ...vm,
        bootstrap: guarded(source.bootstrap),
      };
    if (!source.runnerUrl && control.port === undefined)
      throw new Error(
        "Create VM needs PAWS_RUNNER_URL on a worker that runs without the runner listener.",
      );
    const runnerVersion = control.serverVersion ?? (await source.latestRelease());
    if (runnerVersion === null)
      throw new Error(
        "Create VM could not find the latest runner release on GitHub to install on the VM.",
      );
    const installer = source.installer();
    if (installer === null)
      throw new Error("Create VM needs deploy/linux/install.sh next to Paws.");
    const runnerApi = new URL(source.runnerUrl ?? source.publicUrl);
    if (!source.runnerUrl && control.port !== undefined) runnerApi.port = String(control.port);
    const bootstrap = createExeDevBootstrap({
      exeDev: provider,
      runnerVersion,
      installer,
      mise: PINNED_MISE["linux-x64"],
      runnerApiUrl: runnerApi.origin,
      controlPlaneUrl: new URL(source.publicUrl).origin,
      serverCa: source.serverCa ?? null,
      tailnet: { authKey, release: PINNED_TAILSCALE.amd64 },
    });
    return { ...vm, bootstrap: guarded(bootstrap) };
  };
}
