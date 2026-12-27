import {
  createRunnerBootstrap,
  isTailnetUrl,
  PINNED_MISE,
  PINNED_TAILSCALE,
  type RunnerBootstrap,
  type RunnerBootstrapOptions,
} from "../provisioning";

export type IssueVmBootstrapSource = {
  installer: () => string | null;
  publicUrl: string | null;
  enrollmentUrl?: string | null;
  runnerUrl?: string | null;
  serverCa?: string | null;
  runnerControl: () => Promise<{ port?: number; serverVersion: string | null } | null>;
  latestRelease: () => Promise<string | null>;
  previewTag?: (vm: string) => Promise<string | null>;
  /* Why: The key saved on Workspace › Runner VMs: a pasted auth key, or an OAuth client that mints
   * one key per VM.
   */
  tailnetKeys?: {
    configured(): boolean;
    authKey(
      vm: string,
      signal?: AbortSignal,
      previewTag?: string | null,
    ): string | null | Promise<string | null>;
  };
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
    const keys = source.tailnetKeys ?? { configured: () => false, authKey: () => null };
    const tailnetUrl = isTailnetUrl(controlPlaneUrl)
      ? source.enrollmentUrl
        ? "PAWS_RUNNER_ENROLLMENT_URL"
        : "PAWS_PUBLIC_URL"
      : isTailnetUrl(source.runnerUrl ?? null)
        ? "PAWS_RUNNER_URL"
        : null;
    if (tailnetUrl !== null && !keys.configured())
      throw new Error(
        `Create VM needs a Tailscale OAuth client or auth key: ${tailnetUrl} is on a tailnet (.ts.net), so the VM must join it to reach this Paws. Save one on Workspace › Runner VMs.`,
      );
    const control = await source.runnerControl();
    if (!control) throw new Error("Create VM needs runner control to be configured.");
    const guard = <T>(name: string, action: () => Promise<T>) =>
      source.guardBootstrap ? source.guardBootstrap(id, name, action) : action();
    const guarded = (bootstrap: RunnerBootstrap): RunnerBootstrap => {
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
        installAgents: (name, ...rest) => guard(name, () => bootstrap.installAgents(name, ...rest)),
        sealImage: (name) => guard(name, () => bootstrap.sealImage(name)),
        checkImage: (name) => guard(name, () => bootstrap.checkImage(name)),
      };
    };
    if (source.bootstrap) return guarded(source.bootstrap);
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
    const runnerApi = new URL(source.runnerUrl ?? controlPlaneUrl);
    if (!source.runnerUrl && control.port !== undefined) runnerApi.port = String(control.port);
    return guarded(
      createRunnerBootstrap({
        provider,
        runnerVersion,
        installer,
        mise: PINNED_MISE["linux-x64"],
        runnerApiUrl: runnerApi.origin,
        controlPlaneUrl: new URL(controlPlaneUrl).origin,
        serverCa: source.serverCa ?? null,
        tailnet: {
          previewTag: source.previewTag,
          authKey: (vm, tag) => keys.authKey(vm, undefined, tag),
          configured: () => keys.configured(),
          release: PINNED_TAILSCALE.amd64,
        },
      }),
    );
  };
}
