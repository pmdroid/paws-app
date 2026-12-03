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

/** Packages install detached: one exe.dev exec ends after 30 s, and apt can take longer. */
const PACKAGES = "/tmp/paws-iv-packages";
const packagesStart = (apt: string) =>
  `rm -f ${PACKAGES}.exit; setsid nohup sh -c '${apt}; echo $? > ${PACKAGES}.tmp && mv ${PACKAGES}.tmp ${PACKAGES}.exit' > ${PACKAGES}.log 2>&1 < /dev/null &`;
const PACKAGES_POLL = `if [ -s ${PACKAGES}.exit ]; then echo "exited $(cat ${PACKAGES}.exit)"; tail -c 300 ${PACKAGES}.log; else echo running; fi`;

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

  async function installPackages(name: string, packages: string[]) {
    await exec(
      name,
      packagesStart(issueVmAptCommand(packages)),
      30_000,
      "starting package install",
    );
    const deadline = clock.now() + 900_000;
    for (;;) {
      await clock.sleep(2_000);
      const polled = await exeDev.execVm(name, PACKAGES_POLL, { timeoutMs: 30_000 });
      if (polled.exitCode !== 0)
        throw new Error(`${name}: reading the package install failed: ${polled.stderr.trim()}`);
      const [state = "", ...log] = polled.stdout.split("\n");
      if (state.trim() === "exited 0") return;
      if (state.startsWith("exited"))
        throw new Error(`${name}: installing packages failed: ${log.join("\n").trim()}`);
      if (clock.now() >= deadline) throw new Error(`${name}: installing packages timed out`);
    }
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
      if (input.packages?.length) await installPackages(input.name, input.packages);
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
