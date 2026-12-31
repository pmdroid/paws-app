import { afterEach, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { openPawsStore } from "../src/db";
import { startPaws, type PawsProcess } from "../src/index";
import { setupLink } from "../src/onboarding";
import { runPluginCli } from "../src/plugin-packages";
import { createAdminLink, WORKSPACE_COOKIE } from "../src/workspace";
import { tempHome } from "./helpers";
import { packagedPlugin } from "./packaged-plugin";
import { trackerPage } from "./trackers";

const ORIGIN = "https://paws.example";
const PACKAGE = join(import.meta.dir, "../packages/plugin-linear");
const realFetch = globalThis.fetch;
const running: PawsProcess[] = [];
afterEach(async () => {
  for (const paws of running.splice(0)) await paws.stop();
  globalThis.fetch = realFetch;
});

type Answer = Readonly<{
  csrfToken: string;
  sources: { source: string; state: string }[];
}>;

/* Why: GitHub and Linear are simulated. Any other address answers 503. */
function outside() {
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
    if (url === "https://api.github.com/user")
      return Response.json({ id: 7, login: "ada", name: "Ada", type: "User" });
    if (url === "https://api.linear.app/oauth/revoke") return Response.json({});
    if (url === "https://api.linear.app/oauth/token")
      return Response.json({
        access_token: "fake-access",
        refresh_token: "fake-refresh",
        expires_in: 3600,
        scope: "read write",
      });
    if (
      url === "https://api.linear.app/graphql" &&
      String(init?.body).includes("PawsIdentifyMember")
    )
      return Response.json({
        data: { viewer: { id: "ada", active: true, app: false, organization: { id: "org" } } },
      });
    if (url === "https://api.linear.app/graphql" && String(init?.body).includes("PawsSource"))
      return Response.json({
        data: { viewer: { id: "app", app: true, organization: { id: "org", name: "Acme" } } },
      });
    return Response.json({}, { status: 503 });
  };
  globalThis.fetch = Object.assign(answer, { preconnect: () => undefined });
}

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

async function start(home: string, env: Record<string, string> = {}) {
  const paws = await startPaws({
    PAWS_HOME: home,
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_PUBLIC_URL: ORIGIN,
    ...env,
  });
  running.push(paws);
  await paws.ready;
  const send = (path: string, cookie = "", init: RequestInit = {}) =>
    paws.server.fetch(
      new Request(new URL(path, ORIGIN).href, {
        ...init,
        headers: { cookie, ...(init.headers as Record<string, string>) },
      }),
    );
  const json = async (path: string, cookie = "") =>
    (await (await send(path, cookie)).json()) as Answer;
  const cookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .find((c) => c.startsWith(`${WORKSPACE_COOKIE}=`))!;
  return {
    send,
    json,
    session: (cookie = "") => json("/api/auth/session", cookie),
    async signIn(path = "/auth/github") {
      const begun = path.startsWith("/setup?")
        ? await send("/setup", "", {
            method: "POST",
            headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: new URL(path, ORIGIN).searchParams.get("token")!,
              appId: "1",
              clientId: "app-client",
              clientSecret: "fixture-secret",
              privateKeyPem: privateKey,
              webhookSecret: "fixture-webhook",
            }).toString(),
          })
        : await send(path);
      const state = new URL(begun.headers.get("location")!).searchParams.get("state");
      const cookie = begun.headers.getSetCookie()[0]!.split(";")[0]!;
      return cookieOf(await send(`/auth/github/callback?state=${state}&code=fixture`, cookie));
    },
    async adminLink() {
      const made = await createAdminLink(paws.store, {
        publicUrl: ORIGIN,
        person: null,
        now: Date.now(),
      });
      if ("error" in made) throw new Error(made.error);
      return cookieOf(await send(made.link));
    },
    async trackers(cookie: string) {
      const { sources } = await json("/api/settings/issue-sources", cookie);
      return sources.filter((s) => s.source === "linear");
    },
    linear: (cookie: string) =>
      trackerPage("linear", async (method, path, body) => {
        const { csrfToken } = await json("/api/auth/session", cookie);
        const response = await send(path, cookie, {
          method,
          headers: { origin: ORIGIN, "x-paws-csrf": csrfToken, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, text: await response.text() };
      }),
    async stop() {
      running.splice(running.indexOf(paws), 1);
      await paws.stop();
    },
  };
}
type Paws = Awaited<ReturnType<typeof start>>;

const link = (home: string) => setupLink(join(home, "secrets"), null);

async function installFromFile(home: string) {
  await packagedPlugin("linear");
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  const code = await runPluginCli(["install", PACKAGE], say, say, async () => ({
    ...(await openPawsStore({ url: null, pgliteDir: join(home, "pglite") })),
    secretsDir: join(home, "secrets"),
  }));
  expect({ code, said: said.join("\n") }).toMatchObject({
    code: 0,
    said: expect.stringContaining("Installed Linear"),
  });
}

async function noLinear(paws: Paws, cookie: string) {
  expect(await paws.trackers(cookie)).toEqual([]);
  expect(await paws.session()).toMatchObject({ signIn: "github" });
  for (const path of ["/auth/linear", "/webhooks/linear", "/api/settings/linear-client"])
    expect((await paws.send(path, cookie)).status).toBe(404);
  const alerts: unknown = await paws.json("/api/alerts", cookie);
  expect(alerts).toEqual([]);
}

test("a new Paws opens without Linear, installs it from a file and connects it", async () => {
  outside();
  const home = tempHome();
  let paws = await start(home);
  const cookie = await paws.signIn(link(home));
  expect(await paws.session(cookie)).toMatchObject({ role: "admin" });
  await noLinear(paws, cookie);
  await paws.stop();

  await installFromFile(home);
  paws = await start(home);
  expect(await paws.trackers(cookie)).toMatchObject([{ state: "disconnected" }]);
  const secrets = { clientSecret: "fake-secret", webhookSecret: "fake-webhook" };
  await paws.linear(cookie).save({ clientId: "client" }, secrets);
  const authorize = new URL((await paws.linear(cookie).result("connect")).url);
  expect(authorize.host).toBe("linear.app");

  // Why: Nobody finishes the connect. A restart without any sign-in setting still opens with GitHub.
  await paws.stop();
  paws = await start(home);
  expect(await paws.session()).toMatchObject({ signIn: "github" });
  expect(await paws.session(await paws.signIn())).toMatchObject({ role: "admin" });
  expect(await paws.session(await paws.adminLink())).toMatchObject({ role: "admin" });

  const again = new URL((await paws.linear(cookie).result("connect")).url);
  const state = again.searchParams.get("state");
  const callback = new URL(again.searchParams.get("redirect_uri")!);
  // Security: Someone who signed out since then doesn't connect anything.
  const signedOut = await paws.send(`${callback.pathname}?state=${state}&code=fixture`);
  expect(signedOut.status).toBe(401);
  expect((await paws.linear(cookie).entry()).status?.connected).toBe(false);
  const done = await paws.send(`${callback.pathname}?state=${state}&code=fixture`, cookie);
  expect(done.headers.get("location")).toBe("/dashboard/workspace/plugins/issue-provider/linear");
  expect((await paws.linear(cookie).entry()).status?.connected).toBe(true);
  await paws.stop();

  paws = await start(home, { PAWS_WEBHOOKS: "1" });
  const member = new URL((await paws.linear(cookie).result("link")).url);
  const linked = await paws.send(
    `${callback.pathname}?state=${member.searchParams.get("state")}&code=person`,
    cookie,
  );
  expect(linked.headers.get("location")).toBe("/dashboard/settings/connections");
  expect((await paws.linear(cookie).entry()).member.status?.connected).toBe(true);
  const body = JSON.stringify({
    type: "User",
    action: "remove",
    organizationId: "org",
    data: { id: "ada", active: false },
    webhookTimestamp: Date.now(),
  });
  const removal = await paws.send("/webhooks/linear", "", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-delivery": "member-removed",
      "linear-signature": createHmac("sha256", "fake-webhook").update(body).digest("hex"),
    },
    body,
  });
  expect(removal.status).toBe(200);
  expect(await paws.session(cookie)).toMatchObject({ role: "admin" });
  expect(await paws.session(await paws.signIn())).toMatchObject({ role: "admin" });
  expect(await paws.trackers(cookie)).toMatchObject([{ state: "connected" }]);
  for (const path of ["/auth/linear", "/auth/linear/callback", "/auth/linear/install/callback"])
    expect((await paws.send(path)).status).toBe(404);
  await paws.linear(cookie).press("disconnect");
  expect(await paws.trackers(cookie)).toMatchObject([{ state: "disconnected" }]);
  expect(await paws.session(cookie)).toMatchObject({ role: "admin" });
  const reconnect = new URL((await paws.linear(cookie).result("connect")).url);
  const newState = reconnect.searchParams.get("state");
  await paws.send(`${callback.pathname}?state=${newState}&code=fixture`, cookie);
  expect(await paws.trackers(cookie)).toMatchObject([{ state: "connected" }]);
  expect(await paws.session(cookie)).toMatchObject({ role: "admin" });
  expect(await paws.session(await paws.signIn())).toMatchObject({ role: "admin" });
}, 120_000);
