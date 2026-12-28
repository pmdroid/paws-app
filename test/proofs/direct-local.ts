import { getWorkItemSteps } from "../../src/db";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  homeWithClaude,
  machineEnv,
  openPaws,
  reachable,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/network/**",
    "src/live-preview/**",
    "src/runner-backend/index.ts",
    "src/settings/network.ts",
    "src/settings/vm-providers.ts",
  ],
  summary:
    "Local Paws runs work from a folder and opens its preview on loopback without a network plugin.",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "direct-local");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port;
      await probe.stop(true);
      const folder = await ownersFolder(join(root, "widgets"), {
        ".agents/paws.yaml": `version: 1
preview:
  command: python3 -m http.server "$PORT" --bind "$HOST"
  port: ${port}
`,
        ".agents/closeout.yaml": `specVersion: "0.1"
items:
  - id: served
    kind: command
    gate: beforePR
    exec: ["test","-f","index.html"]
    timeoutSeconds: 60
`,
        "index.html": "Preview from the local work item",
      });
      const home = await homeWithClaude(root);
      const paws = await openPaws({
        ...machineEnv(root, home, network.path),
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "claude-sonnet-5-6",
      });
      closers.push(paws.paws.stop);
      const status = async () =>
        (
          (await (await paws.request("/api/settings/vm-providers")).json()) as {
            network: { active: string; check: { ok: boolean }; preview?: { url: string } };
          }
        ).network;
      const active = await status();
      proof.expect("Direct needs no setup", active.active === "direct" && active.check.ok, active);
      const host = await addVmHost(paws, {
        root,
        signIn: "sk-ant-oat01-local",
        limit: 1,
        steps: (cmd) =>
          cmd.type === "run"
            ? [
                {
                  type: "terminal",
                  command: "sh",
                  args: [
                    "-c",
                    `timeout 60 sh -c 'until test -f "$1"; do sleep 1; done' sh "$1"`,
                    "sh",
                    join(root, "opened"),
                  ],
                },
              ]
            : [],
      });
      closers.unshift(host.stop);
      const repo = await paws.send("/api/local-repositories", { path: folder.path });
      const { itemId } = await paws.send("/api/work", {
        clientToken: "direct-local",
        title: "Preview widgets",
        brief: "Open the widget preview.",
        acceptanceCriteria: "",
        repository: repo.id,
        mode: "code",
      });
      const url = "http://127.0.0.1:" + port;
      await waitCalmly(proof, "the runner reports a preview", async () => {
        const item = await paws.paws.store.run((q) => getWorkItemSteps(q, itemId));
        if (item?.state === "queued") await paws.look();
        if (
          item &&
          ["failed", "cancelled", "manual", "completed", "awaiting_input"].includes(item.state)
        )
          throw new Error(
            "Work ended before the preview was ready: " +
              JSON.stringify({
                state: item.state,
                ran: host.ran.map((v) => v.command.type),
                failures: host.failures,
              }),
          );

        return (await status()).preview?.url === url;
      });
      proof.expect(
        "the preview opens on loopback",
        (await (await fetch(url)).text()).includes("Preview from the local work item"),
        url,
      );
    } finally {
      writeFileSync(join(root, "opened"), "");
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
