import { expect } from "bun:test";
import { join } from "node:path";
import { openPawsStore } from "../src/db";
import { startPaws } from "../src/index";
import { runPluginCli } from "../src/plugin-packages";
import { localEnv, openLocalPaws } from "./local-paws";
import { packagedPlugin } from "./packaged-plugin";

/* Why: Where another service finds this Paws. Only its webhook port is behind it. */
export const PUBLIC = "https://agentbox.example.test";

/* Why: A local Paws as its owner runs it, with only the packages that they installed. */
export async function startLocalPaws(home: string, env: Record<string, string> = {}) {
  const paws = await startPaws({
    ...localEnv(home),
    PAWS_WEBHOOK_PORT: "0",
    PAWS_WEBHOOK_URL: PUBLIC,
    ...env,
  });
  let running = true;
  const stop = async () => {
    if (running) await paws.stop();
    running = false;
  };
  await paws.ready;
  const owner = await openLocalPaws(paws.server);
  return {
    ...owner,
    stop,
    store: paws.store,
    webhooks: `http://127.0.0.1:${paws.webhookServer?.port}`,
    webhookServer: paws.webhookServer,
    async act(path: string, body: unknown = {}, method = "POST") {
      const response = await owner.request(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
        cookies: response.headers.getSetCookie(),
      };
    },
    /* Why: Another site sends the browser back, so the owner's strict cookie stays behind. */
    sentBack(authorizeUrl: string, cookie?: string) {
      const { searchParams } = new URL(authorizeUrl);
      const callback = new URL(searchParams.get("redirect_uri")!);
      expect(callback.origin).toBe(owner.origin);
      callback.search = `?state=${searchParams.get("state")}&code=fixture`;
      return fetch(callback, {
        redirect: "manual",
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
          ...(cookie ? { cookie } : {}),
        },
      });
    },
  };
}

export async function installPackage(home: string, name: string) {
  await packagedPlugin(name);
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  const source = join(import.meta.dir, `../packages/plugin-${name}`);
  const code = await runPluginCli(["install", source], say, say, async () => ({
    ...(await openPawsStore({ url: null, pgliteDir: join(home, "pglite") })),
    secretsDir: join(home, "secrets"),
  }));
  expect({ code, said: said.join("\n") }).toMatchObject({ code: 0 });
}
