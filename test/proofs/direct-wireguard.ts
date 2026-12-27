import { createFakeExeDev } from "../fake-exe-dev";
import { detaching } from "../provisioning-detached";
import { createIssueVmBootstrap } from "../../src/issue-vm";
import {
  createFakeLivePreviewSystem,
  startLivePreview,
  previewNetworkFrom,
} from "../../src/live-preview";
import { networkSchema } from "../../src/network";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/network/**",
    "src/live-preview/**",
    "src/issue-vm/bootstrap.ts",
    "src/provisioning/bootstrap.ts",
  ],
  summary:
    "A fake VM on an existing WireGuard subnet reaches Paws, enrolls and opens a private HTTP preview without a VPN join.",
  agent: () => [],
  async run(proof) {
    const provider = createFakeExeDev();
    const vm = "paws-wg";
    const publicUrl = "https://paws.wg.internal:8787";
    const { direct } = networkSchema.parse({
      direct: { private: ["10.8.0.0/24", "*.wg.internal"] },
    });
    const bootstrap = await createIssueVmBootstrap({
      publicUrl,
      direct,
      installer: () => "#!/bin/sh\n",
      latestRelease: async () => null,
      runnerControl: async () => ({ port: 8788, serverVersion: "1.2.3" }),
      providers: [detaching(provider)],
    })("exe-dev");
    await provider.createVm(vm);
    provider.scriptExec(vm, /\/health'|getent hosts probe\.localhost|network\.json/, () => ({}));
    provider.scriptExec(vm, /runner enroll/, () => ({
      stdout: JSON.stringify({ paired: true, runnerId: "wg1", workspaceId: "owner" }),
    }));
    const outcome = await bootstrap.joinTailnet(vm);
    const runner = await bootstrap.enroll(vm);
    const commands = provider.calls.flatMap((c) => (c.operation === "execVm" ? [c.command] : []));
    proof.expect(
      "the VM checks reach and names before enrollment without joining",
      outcome === "skipped" &&
        commands.length === 4 &&
        commands[0]!.includes(publicUrl + "/health") &&
        commands[1]!.includes("probe.localhost") &&
        runner.runnerId === "wg1",
      commands.length,
    );
    const system = createFakeLivePreviewSystem();
    const opened = await startLivePreview({
      runner: runner.runnerId,
      preview: { command: "bun run dev", port: 5173 },
      system,
      worktree: "/work",
      path: "/bin",
      network: await previewNetworkFrom(
        { network: "direct", direct, runnerApiUrl: "https://paws.wg.internal:8788" },
        async (url) => {
          proof.expect(
            "the interface is selected toward the runner listener",
            url.hostname === "paws.wg.internal" && url.port === "8788",
          );
          return "10.8.0.12";
        },
      ),
      emit: () => {},
    });
    proof.expect(
      "the preview opens only on the listed interface",
      opened?.url === "http://10.8.0.12:5173/" && system.spawned[0]?.env.HOST === "10.8.0.12",
      opened?.url,
    );
    await opened?.stop("run_ended");
    await provider.deleteVm(vm);
    proof.expect(
      "no machine or network service remains",
      (await provider.listVms()).length === 0 &&
        system.commands.length === 0 &&
        system.released.length === 1,
    );
  },
} satisfies Proof;
