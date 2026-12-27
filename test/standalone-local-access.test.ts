import { isPrivateAddress } from "../src/network";
import { testTailnet, testTailnetV6 } from "../packages/plugin-tailscale/test-addresses";
import { testNetwork, tailscalePlugin } from "./network-fixture";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import { startPaws } from "../src/index";
import { loadPublicTls } from "../src/deployment";
import { startServer, type ServerOptions } from "../src/server";
import {
  checkLocalRequest,
  decideWorkspaceMode,
  LOCAL_WORKSPACE_COOKIE,
  startLocalWorkspaceAccess,
  type LocalRequestFacts,
} from "../src/workspace";
import { migratedHome } from "./helpers";
import { createPublicTlsFixture } from "./local/public-tls";
import { localEnv, openLocalPaws, ownPage } from "./local-paws";
import { sqlRows, tempStore } from "./pglite";

const LISTENING = new URL("http://127.0.0.1:8787");
const read: LocalRequestFacts = {
  peer: "127.0.0.1",
  host: "127.0.0.1:8787",
  origin: null,
  fetchSite: "same-origin",
  fetchMode: "cors",
  fetchDest: "empty",
  forwarded: false,
  write: false,
  upgrade: false,
  target: "api",
};
const own = { origin: "http://127.0.0.1:8787" };
const TAILNET_PEER = "100.101.102.103";
const TLS_LISTENING = new URL("https://0.0.0.0:8790");
const PUBLISHED = new URL(`https://agentbox.${testTailnet}:8790`);
const tailnet = { peer: TAILNET_PEER, host: `agentbox.${testTailnet}:8790` };
const link = { fetchSite: "cross-site", fetchMode: "navigate", fetchDest: "document" };
const check = (change: Partial<LocalRequestFacts>, listening = LISTENING) => {
  const result = checkLocalRequest({ ...read, ...change }, listening);
  return result.allowed ? "allowed" : result.reason;
};

describe("the check of a local request", () => {
  test.each<[string, Partial<LocalRequestFacts>]>([
    ["a read by its own page", {}],
    ["a write by its own page", { ...own, write: true }],
    ["a live connection of its own page", { ...own, upgrade: true }],
    ["the name localhost", { host: "LocalHost:8787", origin: "http://localhost:8787" }],
    ["the IPv6 address of this computer", { peer: "::1" }],
    ["the IPv4 address in its IPv6 form", { peer: "::ffff:127.0.0.1" }],
    ["an address typed by the owner", { ...link, fetchSite: "none" }],
    ["a page asked for by a program", { target: "page", fetchSite: null }],
    ["a link on another site to a page", { ...link, target: "page" }],
    ["a link on another port to a page", { ...link, fetchSite: "same-site", target: "page" }],
    ["the way back from an issue source", { ...link, target: "callback" }],
  ])("allows %s", (_what, change) => expect(check(change)).toBe("allowed"));

  test.each<[string, Partial<LocalRequestFacts>, string]>([
    ["another computer", { peer: "192.168.1.20" }, "not_this_computer"],
    ["an unknown peer", { peer: null }, "not_this_computer"],
    ["a proxy", { forwarded: true }, "forwarded"],
    ["no Host", { host: null }, "wrong_host"],
    ["a foreign name that points here", { host: "rebound.example:8787" }, "wrong_host"],
    ["a name under localhost", { host: "a.localhost:8787" }, "wrong_host"],
    ["another port", { host: "127.0.0.1:9999" }, "wrong_host"],
    ["no port", { host: "127.0.0.1" }, "wrong_host"],
    ["a foreign Origin", { origin: "https://site.example" }, "wrong_origin"],
    ["an opaque Origin", { origin: "null", write: true }, "wrong_origin"],
    ["the Origin of another port", { origin: "http://127.0.0.1:9999" }, "wrong_origin"],
    ["the Origin of its other name", { origin: "http://localhost:8787" }, "wrong_origin"],
    ["a write without Origin", { write: true }, "missing_origin"],
    ["a live connection without Origin", { upgrade: true }, "missing_origin"],
    ["a read from another site", { fetchSite: "cross-site" }, "other_site"],
    ["a read from another port", { fetchSite: "same-site" }, "other_site"],
    ["a read that doesn't say its site", { fetchSite: null }, "other_site"],
    ["a source's return that doesn't", { fetchSite: null, target: "callback" }, "other_site"],
    ["a link on another site to data", link, "other_site"],
    ["a frame on another site", { ...link, fetchDest: "iframe", target: "page" }, "other_site"],
    ["a script on another site", { fetchSite: "cross-site", target: "page" }, "other_site"],
  ])("refuses %s", (_what, change, reason) => expect(check(change)).toBe(reason));

  test("opens under this computer's names when it listens on every address", () => {
    expect(check({}, new URL("http://0.0.0.0:8787"))).toBe("allowed");
    expect(check({ host: "localhost:8787" }, new URL("http://[::]:8787"))).toBe("allowed");
  });
});

describe("the check of a request from the tailnet", () => {
  const fromTailnet = (
    change: Partial<LocalRequestFacts>,
    listening = TLS_LISTENING,
    published: URL | null = PUBLISHED,
  ) => {
    const result = checkLocalRequest({ ...read, ...tailnet, ...change }, listening, published, [
      tailscalePlugin().addresses!,
    ]);
    return result.allowed ? "allowed" : result.reason;
  };

  test.each<[string, Partial<LocalRequestFacts>]>([
    ["a read at its HTTPS address", {}],
    ["a write by its own page", { origin: PUBLISHED.origin, write: true }],
    ["a tailnet address in its IPv6 form", { peer: "::ffff:100.64.0.1" }],
    ["the IPv6 range of the tailnet", { peer: testTailnetV6 }],
  ])("allows %s", (_what, change) => expect(fromTailnet(change)).toBe("allowed"));

  test.each<[string, Partial<LocalRequestFacts>, string]>([
    ["an address just outside the tailnet", { peer: "100.128.0.1" }, "not_this_computer"],
    ["an address just below the tailnet", { peer: "100.63.255.255" }, "not_this_computer"],
    ["a public IPv6 address", { peer: "2001:db8::1" }, "not_this_computer"],
    ["another name for this computer", { host: "evil.example:8790" }, "wrong_host"],
    ["the loopback name", { host: "127.0.0.1:8790" }, "wrong_host"],
    ["no Host", { host: null }, "wrong_host"],
    ["a proxy", { forwarded: true }, "forwarded"],
    [
      "a write from the HTTP origin",
      { origin: `http://agentbox.${testTailnet}:8790`, write: true },
      "wrong_origin",
    ],
    ["a write without an Origin", { write: true }, "missing_origin"],
    ["a read from another site", { fetchSite: "cross-site" }, "other_site"],
  ])("refuses %s", (_what, change, reason) => expect(fromTailnet(change)).toBe(reason));

  test("refuses the tailnet without an HTTPS address to open at", () => {
    expect(fromTailnet({}, TLS_LISTENING, null)).toBe("not_this_computer");
    expect(fromTailnet({}, TLS_LISTENING, new URL(`http://agentbox.${testTailnet}:8790`))).toBe(
      "not_this_computer",
    );
  });

  test("refuses the tailnet while it serves plain HTTP", () => {
    expect(fromTailnet({}, new URL("http://0.0.0.0:8790"))).toBe("not_this_computer");
  });

  test("still opens on this computer under its own names", () => {
    expect(fromTailnet({ peer: "127.0.0.1", host: "127.0.0.1:8790" })).toBe("allowed");
    expect(fromTailnet({ peer: "127.0.0.1", host: "localhost:8790" })).toBe("allowed");
  });
});

describe("the names of a local listener", () => {
  test("opens under this computer's names when it listens on every address", () => {
    expect(check({}, new URL("http://0.0.0.0:8787"))).toBe("allowed");
    expect(check({ host: "localhost:8787" }, new URL("http://[::]:8787"))).toBe("allowed");
  });

  test("leaves out the port that HTTP uses by default", () => {
    expect(check({ host: "localhost" }, new URL("http://127.0.0.1:80"))).toBe("allowed");
  });
});

describe("a local Paws", () => {
  let paws: Awaited<ReturnType<typeof startPaws>>;
  let local: Awaited<ReturnType<typeof openLocalPaws>>;
  beforeAll(async () => {
    paws = await startPaws(localEnv(await migratedHome()));
    local = await openLocalPaws(paws.server);
  }, 60_000);
  afterAll(async () => paws?.stop());

  const sessions = async () =>
    (
      await sqlRows<{ n: number }>(paws.store, "SELECT count(*)::int AS n FROM workspace_session")
    )[0]!.n;
  /* Why: `fetch` sets some of these headers itself, so a request that leaves one out or changes it goes out by hand. */
  const send = (path: string, headers: Record<string, string>, method = "GET") =>
    new Promise<{ status: number; body: string; cookies: string[] }>((resolve, reject) => {
      const sent = httpRequest(local.origin + path, { method, headers }, (answer) => {
        let body = "";
        answer.setEncoding("utf8");
        answer.on("data", (part: string) => (body += part));
        answer.on("end", () =>
          resolve({
            status: answer.statusCode!,
            body,
            cookies: answer.headers["set-cookie"] ?? [],
          }),
        );
      });
      sent.on("upgrade", (_answer, socket) => {
        socket.destroy();
        reject(new Error("The live connection opened."));
      });
      sent.on("error", reject);
      sent.end();
    });

  test("answers its own page under both names, and what that page downloads", async () => {
    expect((await local.request("/api/issues")).status).toBe(200);
    const download = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    expect((await local.request("/api/issues", { headers: download })).status).toBe(200);
    const named = `http://localhost:${paws.server.port}`;
    const opened = await fetch(`${named}/api/auth/session`, { headers: ownPage(named) });
    expect(opened.status).toBe(200);
  });

  test("keeps the session over a reload, in a cookie for this computer only", async () => {
    const before = await sessions();
    const again = await local.request("/api/auth/session");
    expect(again.status).toBe(200);
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(await again.json()).toMatchObject({ csrfToken: local.session.csrfToken });
    expect(await sessions()).toBe(before);
    const first = await fetch(`${local.origin}/api/auth/session`, {
      headers: ownPage(local.origin),
    });
    const [cookie, ...rest] = first.headers.getSetCookie();
    expect(rest).toEqual([]);
    expect(cookie).toMatch(
      new RegExp(`^${LOCAL_WORKSPACE_COOKIE}=[\\w-]{43}; HttpOnly; SameSite=Strict; Path=/$`),
    );
  });

  test.each<[string, Record<string, string>]>([
    ["a foreign Host", { host: "rebound.example" }],
    ["a foreign Origin", { origin: "https://site.example" }],
    ["another site", { "sec-fetch-site": "cross-site" }],
    ["another localhost port", { "sec-fetch-site": "same-site" }],
    ["a link on another site", { ...linkHeaders() }],
    ["a request with Forwarded", { forwarded: "for=127.0.0.1" }],
    ["a request with X-Forwarded-For", { "x-forwarded-for": "127.0.0.1" }],
    ["a request with X-Forwarded-Proto", { "x-forwarded-proto": "http" }],
    ["a request with a Tailscale header", { "tailscale-user-login": "ada@example.com" }],
  ])("gives %s no data and no session", async (_who, headers) => {
    const before = await sessions();
    for (const path of ["/api/auth/session", "/api/issues", "/api/settings/issue-sources"]) {
      const answer = await send(path, {
        cookie: local.cookie,
        "sec-fetch-site": "same-origin",
        ...headers,
      });
      expect([path, answer.status, answer.cookies]).toEqual([path, 403, []]);
      expect(Object.keys(JSON.parse(answer.body) as object)).toEqual(["error"]);
    }
    expect(await sessions()).toBe(before);
  });

  test("refuses a read that doesn't say which site it comes from", async () => {
    for (const path of ["/api/auth/session", "/api/issues"])
      expect((await send(path, { cookie: local.cookie })).status).toBe(403);
    expect((await send("/health", {})).status).toBe(200);
    expect((await send("/health", { "x-forwarded-for": "127.0.0.1" })).status).toBe(403);
  });

  test("a link on another site opens the page, without the session or its token", async () => {
    const before = await sessions();
    const page = await send("/dashboard", linkHeaders());
    expect(page.status).toBe(200);
    expect(page.cookies).toEqual([]);
    expect(page.body).not.toContain(local.session.csrfToken);
    expect(
      (await send("/dashboard", { ...linkHeaders(), "sec-fetch-dest": "iframe" })).status,
    ).toBe(403);
    expect(await sessions()).toBe(before);
  });

  test("takes a write only from its own page with the session's token", async () => {
    const page = {
      ...ownPage(local.origin),
      cookie: local.cookie,
      "x-paws-csrf": local.session.csrfToken,
    };
    const { origin: _origin, ...noOrigin } = page;
    const { "x-paws-csrf": _token, ...noToken } = page;
    for (const [path, method] of [
      ["/api/auth/logout", "POST"],
      ["/api/settings/agents", "PUT"],
      ["/api/work", "POST"],
    ] as const) {
      for (const headers of [
        { ...page, origin: "https://site.example" },
        { ...page, "sec-fetch-site": "same-site" },
        noOrigin,
        noToken,
        { ...page, "x-paws-csrf": "wrong" },
      ])
        expect([path, (await send(path, headers, method)).status]).toEqual([path, 403]);
      if (path !== "/api/auth/logout")
        expect((await send(path, page, method)).status).not.toBe(403);
    }
    expect((await local.request("/api/issues")).status).toBe(200);
  });

  test("starts no live connection for another site", async () => {
    const upgrade = { connection: "Upgrade", upgrade: "websocket", cookie: local.cookie };
    for (const origin of ["https://site.example", "http://127.0.0.1:1", undefined])
      expect(
        (
          await send("/api/issues", {
            ...upgrade,
            "sec-fetch-site": "same-origin",
            ...(origin === undefined ? {} : { origin }),
          })
        ).status,
      ).toBe(403);
  });

  test("answers no webhook that came through a proxy", async () => {
    for (const path of ["/webhooks/github", "/webhooks/linear", "/webhooks/issues/jira"])
      expect((await send(path, { "x-forwarded-for": "203.0.113.7" }, "POST")).status).toBe(403);
  });
});

const ADDRESSES = Object.values(networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .filter((address) => address.family === "IPv4" && !address.internal)
  .map((address) => address.address);
const onTailnet = (address: string) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address);
const OTHER_ADDRESS = ADDRESSES.find((address) => !onTailnet(address));
const TAILNET_ADDRESS = ADDRESSES.find(onTailnet);

test.skipIf(OTHER_ADDRESS === undefined)(
  "the peer comes from the connection and not from a header",
  async () => {
    const { db, close } = await tempStore();
    const server = await openToTheNetwork(db);
    try {
      const ask = (host: string) =>
        fetch(`http://${host}:${server.port}/api/auth/session`, {
          headers: {
            host: `localhost:${server.port}`,
            "sec-fetch-site": "same-origin",
            "x-real-ip": "127.0.0.1",
          },
        });
      expect((await ask("127.0.0.1")).status).toBe(200);
      const refused = await ask(OTHER_ADDRESS!);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({
        error: "This Paws opens only on localhost or a private network you listed.",
      });
    } finally {
      await server.stop(true);
      await close();
    }
  },
);

test.skipIf(TAILNET_ADDRESS === undefined)(
  "opens over HTTPS at its published address for a computer on the tailnet",
  async () => {
    const { db, close } = await tempStore();
    const root = mkdtempSync(join(tmpdir(), "paws-local-tailnet-"));
    testNetwork(db, root);
    const files = createPublicTlsFixture(root);
    const tls = loadPublicTls(files)!;
    const server = await openToTheNetwork(db, {
      tls,
      statusEnv: { PAWS_PUBLIC_URL: `https://agentbox.${testTailnet}:8790` },
    });
    const ask = (host: string) =>
      fetch(`https://${TAILNET_ADDRESS}:${server.port}/api/auth/session`, {
        headers: { host, "sec-fetch-site": "same-origin" },
        tls: { rejectUnauthorized: false },
      });
    try {
      const opened = await ask(`agentbox.${testTailnet}:8790`);
      expect(opened.status).toBe(200);
      expect(opened.headers.get("set-cookie")).toContain(`${LOCAL_WORKSPACE_COOKIE}=`);
      expect((await ask(`evil.example:${server.port}`)).status).toBe(403);
    } finally {
      await server.stop(true);
      await close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

async function openToTheNetwork(store: Db, extra: Partial<ServerOptions> = {}) {
  await decideWorkspaceMode({
    store,
    local: true,
    publicDashboard: false,
    credential: async () => null,
  });
  const { access } = startLocalWorkspaceAccess({ store });
  return startServer({ hostname: "0.0.0.0", port: 0, store, workspaceAccess: access, ...extra });
}

function linkHeaders(): Record<string, string> {
  return {
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
  };
}

test("the owner's listed WireGuard peers need the published HTTPS name", () => {
  const published = new URL("https://paws.wg.internal:8790");
  const request = { ...read, peer: "10.8.0.12", host: published.host };
  const networks = [{ label: "WireGuard", hosts: ["*.wg.internal"], ranges: ["10.8.0.0/24"] }];
  expect(checkLocalRequest(request, TLS_LISTENING, published, networks).allowed).toBe(true);
  expect(checkLocalRequest(request, TLS_LISTENING, published).allowed).toBe(false);
  expect(
    checkLocalRequest(
      { ...request, host: "foreign.wg.internal:8790" },
      TLS_LISTENING,
      published,
      networks,
    ).allowed,
  ).toBe(false);
});

test("only the selected plugin adds a host suffix", () => {
  const networks = [tailscalePlugin().addresses!];
  expect(isPrivateAddress("agentbox." + testTailnet)).toBe(false);
  expect(isPrivateAddress("AGENTBOX." + testTailnet.toUpperCase() + ".", networks)).toBe(true);
  expect(isPrivateAddress(testTailnet + ".example.com", networks)).toBe(false);
});
