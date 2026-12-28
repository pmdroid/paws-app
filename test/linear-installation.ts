import "./quiet-journal";
import { afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type Db } from "../src/db";
import { startPaws, type PawsProcess, type StartOptions } from "../src/index";
import { githubSignIn } from "./github-sign-in";
import { createAdminLink, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { migratedHome, withHomeStore } from "./helpers";
import { packagedPlugin, storePlugin } from "./packaged-plugin";

export const ORIGIN = "https://paws.example";
const cleanups: (() => Promise<unknown> | void)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

export async function linearInstallation(linear: ((code: string) => string) | null) {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const cookies = await withHomeStore(home, async (db) => {
    const { principal, member } = await githubSignIn(db, home);
    if (linear !== null) await installLinear(db, linear);
    const session = async ({ workspaceId, userId }: typeof principal) => {
      const { token } = await issueWorkspaceSession(db, { workspaceId, userId, now: Date.now() });
      return `${WORKSPACE_COOKIE}=${token}`;
    };
    return { admin: await session(principal), member: await session(member) };
  });
  return { home, cookies };
}

export async function installLinear(db: Db, change = (code: string) => code) {
  await packagedPlugin("linear");
  const dist = join(import.meta.dir, "../packages/plugin-linear/dist");
  const manifest = await Bun.file(join(dist, "paws-plugin.json")).json();
  const code = new TextEncoder().encode(change(await Bun.file(join(dist, "plugin.js")).text()));
  const sha256 = createHash("sha256").update(code).digest("hex");
  await storePlugin(db, { ...manifest, sha256 }, code);
}

export async function openInstallation(
  home: string,
  env: Record<string, string> = {},
  options: StartOptions = {},
) {
  const paws: PawsProcess = await startPaws(
    {
      PAWS_HOME: home,
      PAWS_HOST: "127.0.0.1",
      PAWS_PORT: "0",
      PAWS_PUBLIC_DASHBOARD: "1",
      PAWS_PUBLIC_TLS: "proxy",
      PAWS_PUBLIC_URL: ORIGIN,
      LINEAR_CLIENT_ID: "client",
      LINEAR_CLIENT_SECRET: "fake-secret",
      ...env,
    },
    { linearPlugin: true, ...options },
  );
  cleanups.push(() => paws.stop());
  await paws.ready;
  const get = (path: string, cookie = "") =>
    paws.server.fetch(new Request(new URL(path, ORIGIN).href, { headers: { cookie } }));
  const session = async (cookie = "") => {
    const response = await get("/api/auth/session", cookie);
    return (await response.json()) as Record<string, unknown>;
  };
  const alerts = async (cookie: string) =>
    ((await (await get("/api/alerts", cookie)).json()) as { id: string; detail: string }[]).filter(
      ({ id }) => id.startsWith("linear_outage:"),
    );
  const adminLink = async () => {
    const made = await createAdminLink(paws.store, {
      publicUrl: ORIGIN,
      person: null,
      now: Date.now(),
    });
    if ("error" in made) throw new Error(made.error);
    const response = await get(made.link);
    const cookie = response.headers.getSetCookie().find((c) => c.startsWith(WORKSPACE_COOKIE));
    return session(cookie?.split(";")[0]);
  };
  const { server, store, stop } = paws;
  return { server, store, stop, get, session, alerts, adminLink };
}
