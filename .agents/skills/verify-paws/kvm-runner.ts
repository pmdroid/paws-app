import type { FakeStep } from "../../../src/acp/testing/script";
import { createServer, connect } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { startVm, type PawsAddresses } from "../../../test/proofs/fixtures/standalone-vms";

const {
  id,
  paws,
  token,
  steps,
}: { id: string; paws: PawsAddresses; token: string; steps: FakeStep[] } = JSON.parse(
  readFileSync("/run/verification.json", "utf8"),
);
const emit = (data: object) =>
  writeFileSync("/dev/ttyS1", "\nPAWS_F57 " + JSON.stringify(data) + "\n");
const failed = (error: unknown) => {
  const stack = error instanceof Error ? error.stack : "";
  emit({
    failure:
      (error instanceof Error ? error.name : "unknown") +
      " " +
      stack
        ?.match(/runner.js:\d+:\d+/g)
        ?.slice(0, 4)
        .join(" "),
  });
  process.exit(1);
};
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
emit({ id, boot });
for (const url of [paws.controlPlaneUrl, paws.runnerApiUrl]) {
  const port = Number(new URL(url).port);
  const proxy = createServer((socket) => {
    const upstream = connect(port, "10.0.2.100");
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>((resolve) => proxy.listen(port, "127.0.0.1", resolve));
}
await startVm({
  id,
  root: "/tmp/runner",
  paws,
  token,
  steps: (command) => (command.type === "run" ? steps : []),
  programs: () => ({ providerCli: () => "/opt/verification/reviewer" }),
  agentScript: "/opt/verification/fake-agent.js",
  enrolled: (runnerId) => emit({ runnerId }),
  ran(command) {
    if (command.type !== "run" && command.type !== "checks" && command.type !== "review") return;
    const { type, itemId, runId, runnerId, repository, generation } = command;
    const profile =
      "profile" in command
        ? { agent: command.profile.agent, model: command.profile.model }
        : undefined;
    emit({
      type,
      itemId,
      runId,
      runnerId,
      generation,
      repository: { baseSha: repository.baseSha },
      profile,
    });
  },
  failed,
}).catch(failed);
