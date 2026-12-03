import type {
  BootstrapClock,
  ExeDev,
  ExeDevBootstrap,
  ExeDevVmSize,
  InstallStatus,
  StartInstallResult,
} from "../provisioning";
import type { ProviderIssueVms } from "./driver";
import { issueVmAptCommand } from "./resources";
import { ISSUE_VM_SLEEP_CHECK } from "./sleep-check";

export function createExeDevIssueVms({
  exeDev,
  bootstrap,
  size,
  remember,
  clock = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
}: {
  exeDev: ExeDev;
  bootstrap: ExeDevBootstrap;
  size: () => ExeDevVmSize;
  remember: (name: string, id: string) => void | Promise<void>;
  clock?: BootstrapClock;
}): ProviderIssueVms {
  async function exec(name: string, command: string, timeoutMs: number, action: string) {
    const result = await exeDev.execVm(name, command, { timeoutMs });
    if (result.exitCode !== 0)
      throw new Error(`${name}: ${action} failed: ${result.stderr.trim().slice(-300)}`);
  }

  return {
    async create(input) {
      const configured = size();
      const diskGb = Math.max(configured.diskGb ?? 0, input.size.diskGb ?? 0);
      const created = await exeDev.createVm(input.name, {
        ...configured,
        cpu: Math.max(configured.cpu ?? 0, input.size.cpu ?? 0),
        memoryGb: Math.max(configured.memoryGb ?? 0, input.size.memoryGb ?? 0),
        ...(diskGb > 0 ? { diskGb } : {}),
      });
      await remember(input.name, created.id);
      if (input.packages?.length)
        await exec(input.name, issueVmAptCommand(input.packages), 300_000, "installing packages");
      const deadline = clock.now() + 900_000;
      let status: InstallStatus | StartInstallResult = await bootstrap.startInstall(
        input.name,
        await input.mintToken(),
      );
      while (status === "started" || status === "running") {
        if (clock.now() >= deadline) throw new Error(`${input.name}: runner install timed out`);
        await clock.sleep(1_000);
        status = await bootstrap.installStatus(input.name);
      }
      if (status !== "succeeded") throw new Error(`${input.name}: runner install failed`);
      await bootstrap.stageToken(input.name, await input.mintToken());
      await bootstrap.joinTailnet(input.name);
      const runner = await bootstrap.enroll(input.name);
      await bootstrap.startRunner(input.name);
      return runner;
    },
    async sleep(name) {
      const { state } = await exeDev.getVm(name);
      if (state === "paused" || state === "stopped") return;
      await exec(name, ISSUE_VM_SLEEP_CHECK, 60_000, "checking runner sign-in before pause");
      await exeDev.pauseVm(name);
    },
    wake: (name) => exeDev.resumeVm(name),
    remove: (name) => exeDev.deleteVm(name),
  };
}
