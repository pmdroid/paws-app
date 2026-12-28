import { guestConnection } from "./boat-bridge";
import { agents, programs, reviewReadFix, guestBubblewrap } from "./programs";
import type { FakeStep } from "../../../src/acp/testing/script";
import { forward } from "./kvm-proxy";
import { connect } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { startVm, type PawsAddresses } from "../../../test/proofs/fixtures/standalone-vms";

const {
  boat,
  bridge,
  id,
  paws,
  token,
  steps,
  relayToken,
  relayUrl,
}: {
  boat?: boolean;
  bridge?: { origin: string; token: string };
  relayToken?: string;
  relayUrl?: string;
  id: string;
  paws: PawsAddresses;
  token: string;
  steps: FakeStep[];
} = JSON.parse(readFileSync("/run/verification.json", "utf8"));
if (boat) writeFileSync("/run/verification.json", "");
const emit = (data: object) =>
  writeFileSync(
    boat ? "/var/lib/verification/events" : "/dev/ttyS1",
    "\nPAWS_F57 " + JSON.stringify(data) + "\n",
    { flag: "a" },
  );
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
if (bridge) {
  for (const url of [paws.controlPlaneUrl, paws.runnerApiUrl, relayUrl!])
    await guestConnection(bridge, Number(new URL(url).port));
} else if (!boat)
  for (const url of [paws.controlPlaneUrl, paws.runnerApiUrl, ...(relayUrl ? [relayUrl] : [])]) {
    const port = Number(new URL(url).port);
    await forward(port, () => connect(port, "10.0.2.100"));
  }
if (relayUrl && !boat) {
  for (const program of ["/opt/verification/node", guestBubblewrap]) {
    const check = Bun.spawnSync([program, "--version"], { stdout: "ignore", stderr: "ignore" });
    if (check.exitCode !== 0) {
      emit({
        failure:
          program === guestBubblewrap
            ? "Bubblewrap cannot start"
            : "Node cannot start in the guest",
      });
      process.exit(1);
    }
  }
}
if (relayUrl) {
  const probe = await fetch(relayUrl + "/v1/messages", { signal: AbortSignal.timeout(8000) });
  if (probe.status !== 403) throw Error("Unexpected relay response");
}
const root = "/var/lib/verification";
await startVm({
  id,
  root,
  paws,
  token,
  steps: (command) => (command.type === "run" ? steps : []),
  ...(relayToken && relayUrl
    ? {
        agents,
        programs: programs(root, "/opt/verification/node", relayUrl, relayToken, guestBubblewrap),
        finished(command) {
          if (command.type === "review") emit({ readFix: reviewReadFix(root) });
        },
      }
    : {
        programs: () => ({ providerCli: () => "/opt/verification/reviewer" }),
        agentScript: "/opt/verification/fake-agent.js",
      }),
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
