import type { NetworkPlugin } from "../plugins";
import { isPrivateAddress, type DirectNetworkSettings } from "../network";
import {
  createRunnerBootstrap,
  PINNED_MISE,
  type RunnerBootstrap,
  type RunnerBootstrapOptions,
} from "../provisioning";

export type IssueVmBootstrapSource = {
  installer: () => string | null;
  publicUrl: string | null;
  enrollmentUrl?: string | null;
  serverCa?: string | null;
  runnerControl: () => Promise<{ serverVersion: string | null } | null>;
  latestRelease: () => Promise<string | null>;
  previewTag?: (vm: string) => Promise<string | null>;
  network?: NetworkPlugin;
  direct?: DirectNetworkSettings;
  providers: readonly RunnerBootstrapOptions["provider"][];
  guardBootstrap?: <T>(provider: string, name: string, action: () => Promise<T>) => Promise<T>;
  bootstrap?: RunnerBootstrap;
};

export function createIssueVmBootstrap(
  source: IssueVmBootstrapSource,
): (provider: string) => Promise<RunnerBootstrap> {
  return async (id) => {
    const provider = source.providers.find((entry) => entry.id === id);
    if (!provider) throw new Error(`Create VM does not support the provider "${id}" yet.`);
    const controlPlaneUrl = source.enrollmentUrl ?? source.publicUrl;
    if (controlPlaneUrl === null)
      throw new Error(
        "Create VM needs PAWS_PUBLIC_URL or PAWS_RUNNER_ENROLLMENT_URL so the VM can reach this Paws.",
      );
    const network = source.network;
    const setting = source.enrollmentUrl ? "PAWS_RUNNER_ENROLLMENT_URL" : "PAWS_PUBLIC_URL";
    const host = new URL(controlPlaneUrl).hostname;
    if (id !== "host" && isPrivateAddress(host))
      throw new Error("Create VM needs a non-loopback address for " + setting + ".");
    if (
      network?.join &&
      network.addresses &&
      isPrivateAddress(host, [network.addresses]) &&
      !(await network.join.configured())
    )
      throw new Error(
        "Create VM needs a network credential because " +
          setting +
          " is on " +
          network.addresses.label +
          ". Save one on Workspace › Plugins.",
      );
    const control = await source.runnerControl();
    if (!control)
      throw new Error(
        "Create VM needs an HTTPS address of this Paws: PAWS_PUBLIC_URL or PAWS_RUNNER_ENROLLMENT_URL.",
      );
    const guard = <T>(name: string, action: () => Promise<T>) =>
      source.guardBootstrap ? source.guardBootstrap(id, name, action) : action();
    const guarded = (bootstrap: RunnerBootstrap): RunnerBootstrap => {
      if (!source.guardBootstrap) return bootstrap;
      return {
        ...bootstrap,
        startInstall: (name, token) => guard(name, () => bootstrap.startInstall(name, token)),
        installStatus: (name, mode) => guard(name, () => bootstrap.installStatus(name, mode)),
        stageToken: (name, token) => guard(name, () => bootstrap.stageToken(name, token)),
        joinNetwork: (name) => guard(name, () => bootstrap.joinNetwork(name)),
        enroll: (name) => guard(name, () => bootstrap.enroll(name)),
        resetIdentity: (name) => guard(name, () => bootstrap.resetIdentity(name)),
        startRunner: (name, ...rest) => guard(name, () => bootstrap.startRunner(name, ...rest)),
        installAgents: (name, ...rest) => guard(name, () => bootstrap.installAgents(name, ...rest)),
        sealImage: (name) => guard(name, () => bootstrap.sealImage(name)),
        checkImage: (name) => guard(name, () => bootstrap.checkImage(name)),
      };
    };
    if (source.bootstrap) return guarded(source.bootstrap);
    const runnerVersion = control.serverVersion ?? (await source.latestRelease());
    if (runnerVersion === null)
      throw new Error(
        "Create VM could not find the latest runner release on GitHub to install on the VM.",
      );
    const installer = source.installer();
    if (installer === null)
      throw new Error("Create VM needs deploy/linux/install.sh next to Paws.");
    return guarded(
      createRunnerBootstrap({
        provider,
        runnerVersion,
        installer,
        mise: PINNED_MISE["linux-x64"],
        controlPlaneUrl: new URL(controlPlaneUrl).origin,
        serverCa: source.serverCa ?? null,
        network: network?.join,
        previewTag: source.previewTag,
        previewNetwork: {
          network: network?.preview ? network.definition.name : "direct",
          direct: source.direct ?? { private: [], preview_host: null },
        },
      }),
    );
  };
}
