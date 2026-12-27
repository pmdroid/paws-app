import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { allowedConnectHost, openToolEgress, publicTarget } from "./tool-egress";

function request(directory: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(join(directory, "proxy.sock"), () =>
      socket.write(line + "\r\n\r\n"),
    );
    socket.on("error", reject);
    socket.once("data", (data) => {
      resolve(data.toString());
      socket.destroy();
    });
  });
}

test("proxy denies non-CONNECT, wrong host, port, and private or mixed DNS results", async () => {
  const seen: string[] = [];
  const proxy = await openToolEgress(["api.osv.dev"], new AbortController().signal, {
    resolve: async (host) => {
      seen.push(host);
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ];
    },
    connect: () => {
      throw new Error("unexpected connect");
    },
  });
  try {
    for (const line of [
      "GET https://api.osv.dev HTTP/1.1",
      "CONNECT api.osv.dev.evil.test:443 HTTP/1.1",
      "CONNECT api.osv.dev:80 HTTP/1.1",
      "CONNECT api.osv.dev:443 HTTP/1.1",
    ])
      expect(await request(proxy.directory, line)).toContain("403 Forbidden");
    expect(seen).toEqual(["api.osv.dev"]);
    expect(proxy.failed()).toBe(true);
  } finally {
    proxy.close();
  }
  expect(existsSync(proxy.directory)).toBe(false);
});

test("an authorized connection uses the checked public address, then abort tears down both ends", async () => {
  const upstreams = new Set<Socket>();
  const server = createServer((socket) => {
    upstreams.add(socket);
    socket.once("close", () => upstreams.delete(socket));
    socket.on("data", (bytes) => socket.write(bytes));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const ab = new AbortController();
  const addresses: string[] = [];
  const proxy = await openToolEgress(["api.osv.dev"], ab.signal, {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: (address, family) => {
      addresses.push(`${address}/${family}`);
      return createConnection({ host: "127.0.0.1", port });
    },
  });
  const socket = createConnection(join(proxy.directory, "proxy.sock"));
  try {
    const header = new Promise<string>((resolve, reject) => {
      socket.on("error", reject);
      socket.once("data", (data) => resolve(data.toString()));
    });
    socket.write("CONNECT api.osv.dev:443 HTTP/1.1\r\n\r\n");
    expect(await header).toContain("200 Connection established");
    const echoed = new Promise<string>((resolve) =>
      socket.once("data", (data) => resolve(data.toString())),
    );
    socket.write("synthetic-tls-bytes");
    expect(await echoed).toBe("synthetic-tls-bytes");
    expect(addresses).toEqual(["93.184.216.34/4"]);
    expect(proxy.failed()).toBe(false);
    const stopped = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    ab.abort();
    await stopped;
    expect(existsSync(proxy.directory)).toBe(false);
  } finally {
    socket.destroy();
    proxy.close();
    for (const connection of upstreams) connection.destroy();
    server.close();
  }
});

test("CONNECT authority and DNS eligibility are strict without opening a socket", () => {
  const allowed = new Set(["api.osv.dev"]);
  const valid = Buffer.from("CONNECT api.osv.dev:443 HTTP/1.1\r\nHost: api.osv.dev:443\r\n\r\n");
  expect(allowedConnectHost(valid, allowed)).toBe("api.osv.dev");
  for (const line of [
    "GET https://api.osv.dev HTTP/1.1",
    "CONNECT api.osv.dev.evil.test:443 HTTP/1.1",
    "CONNECT api.osv.dev:80 HTTP/1.1",
    "CONNECT 169.254.169.254:443 HTTP/1.1",
  ])
    expect(allowedConnectHost(Buffer.from(line + "\r\n\r\n"), allowed)).toBeUndefined();
  expect(
    allowedConnectHost(Buffer.concat([valid, Buffer.from("pipelined")]), allowed),
  ).toBeUndefined();
  const publicIp = { address: "93.184.216.34", family: 4 };
  expect(publicTarget([publicIp])).toEqual(publicIp);
  expect(publicTarget([publicIp, { address: "169.254.169.254", family: 4 }])).toBeUndefined();
  expect(publicTarget([{ address: "127.0.0.1", family: 4 }])).toBeUndefined();
  expect(publicTarget([])).toBeUndefined();
});
