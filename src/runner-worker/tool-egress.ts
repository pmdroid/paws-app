import { lookup } from "node:dns/promises";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicAddress } from "../public-address";

const HEADER_LIMIT = 8192;
const CONNECTION_LIMIT = 64;
const BYTE_LIMIT = 50 * 1024 * 1024;
const CONNECT_MS = 15_000;

type Addresses = { address: string; family: number }[];
type Transport = {
  resolve?: (hostname: string) => Promise<Addresses>;
  connect?: (address: string, family: number) => Socket;
};

export function allowedConnectHost(
  header: Buffer,
  allowed: ReadonlySet<string>,
): string | undefined {
  if (header.length > HEADER_LIMIT) return undefined;
  const end = header.indexOf("\r\n\r\n");
  if (end < 0 || end + 4 !== header.length) return undefined;
  const match = /^CONNECT ([a-z0-9.-]+):443 HTTP\/1\.[01]$/.exec(
    header.toString("utf8").split("\r\n")[0] ?? "",
  );
  return match?.[1] && allowed.has(match[1]) ? match[1] : undefined;
}
export function publicTarget(addresses: Addresses) {
  return addresses.length && addresses.every(publicAddress) ? addresses[0] : undefined;
}

/* Security: An unshared network namespace reaches only this private socket. The host accepts HTTPS
 * CONNECT for exact manifest hostnames on port 443 and pins the public DNS result. No credentials,
 * request bodies, headers, upstream errors or scanner data are written to logs. TLS remains end-to-end
 * with the pinned scanner, which validates the server certificate; an HTTP CONNECT relay cannot
 * inspect an encrypted HTTP Host header or constrain TLS virtual hosts for a hostile tool. */
export async function openToolEgress(
  hosts: readonly string[],
  signal: AbortSignal,
  transport: Transport = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "paws-tool-net-"));
  const path = join(directory, "proxy.sock");
  const allowed = new Set(hosts);
  const sockets = new Set<Socket>();
  let connections = 0;
  let bytes = 0;
  let failed = false;
  let closed = false;
  const watch = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > BYTE_LIMIT) {
        failed = true;
        for (const active of sockets) active.destroy();
      }
    });
  };
  const server = createServer((client) => {
    watch(client);
    if (++connections > CONNECTION_LIMIT || signal.aborted) {
      failed = true;
      return client.destroy();
    }
    let header = Buffer.alloc(0);
    const refuse = () => {
      failed = true;
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    };
    client.setTimeout(CONNECT_MS, () => {
      failed = true;
      client.destroy();
    });
    const readHeader = (data: Buffer) => {
      if (header.length + data.length > HEADER_LIMIT) {
        failed = true;
        return client.destroy();
      }
      header = Buffer.concat([header, data]);
      const end = header.indexOf("\r\n\r\n");
      if (end < 0) return;
      client.off("data", readHeader);
      client.pause();
      const host = allowedConnectHost(header, allowed);
      if (!host) return refuse();
      (async () => {
        try {
          const addresses = await (transport.resolve ?? ((name) => lookup(name, { all: true })))(
            host,
          );
          if (signal.aborted || client.destroyed) return;
          const first = publicTarget(addresses);
          if (!first) return refuse();
          const remote = (
            transport.connect ??
            ((address, family) => createConnection({ host: address, family, port: 443 }))
          )(first.address, first.family);
          watch(remote);
          remote.once("error", () => {
            failed = true;
          });
          client.once("close", () => remote.destroy());
          remote.once("close", () => client.destroy());
          remote.setTimeout(CONNECT_MS, () => {
            failed = true;
            remote.destroy();
          });
          remote.once("connect", () => {
            if (signal.aborted || client.destroyed) return remote.destroy();
            client.setTimeout(60_000);
            remote.setTimeout(60_000);
            client.write("HTTP/1.1 200 Connection established\r\n\r\n");
            client.pipe(remote);
            remote.pipe(client);
            client.resume();
          });
        } catch {
          refuse();
        }
      })().catch(refuse);
    };
    client.on("data", readHeader);
  });
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(path, 0o600);
    signal.addEventListener("abort", close, { once: true });
    signal.throwIfAborted();
    server.on("error", () => {
      failed = true;
      close();
    });
    return { directory, close, failed: () => failed };
  } catch (error) {
    close();
    throw error;
  }
}

/* Why: Python is only a fixed loopback-to-UNIX bridge in the isolated namespace, not a tool shell.
 * A runner without python3 blocks this capability instead of opening its host network. */
export const EGRESS_LAUNCHER = `import os, select, socket, socketserver, subprocess, sys, threading
class Bridge(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
            upstream.connect('/proxy/proxy.sock')
            endpoints = (self.request, upstream)
            while True:
                ready, _, _ = select.select(endpoints, [], [], 60)
                if not ready: return
                for source in ready:
                    data = source.recv(16384)
                    if not data: return
                    endpoints[1 if source is self.request else 0].sendall(data)
class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    def handle_error(self, request, client_address): pass
with Server(('127.0.0.1', 0), Bridge) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    proxy = 'http://127.0.0.1:' + str(server.server_address[1])
    env = {**os.environ, 'HTTPS_PROXY': proxy, 'HTTP_PROXY': proxy, 'NO_PROXY': ''}
    code = subprocess.call(sys.argv[1:], env=env)
    sys.exit(code if code >= 0 else 128 - code)
`;
