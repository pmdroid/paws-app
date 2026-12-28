import { randomUUID } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import assert from "node:assert/strict";

type Link = { origin: string; token: string };

export function listeners(ports: readonly number[]) {
  const token = randomUUID();
  const allowed = new Set(ports.map(String));
  const app = Bun.serve<{ socket: Socket }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      const target = new URL(req.url).pathname.slice(1);
      if (
        req.headers.get("authorization") !== "Bearer " + token ||
        !allowed.has(target) ||
        req.headers.get("upgrade")?.toLowerCase() !== "websocket"
      )
        return new Response(null, { status: 403, headers: { "x-paws-proof": "denied" } });
      const socket = connect(Number(target), "127.0.0.1");
      socket.on("error", () => socket.destroy());
      if (server.upgrade(req, { data: { socket } })) return;
      socket.destroy();
      return new Response(null, { status: 400 });
    },
    websocket: {
      idleTimeout: 180,
      open(ws) {
        ws.data.socket.on("data", (data) => {
          if (ws.sendBinary(Buffer.from(data)) === 0) ws.close();
        });
        ws.data.socket.on("close", () => ws.close());
      },
      message(ws, chunk) {
        ws.data.socket.write(chunk);
      },
      close(ws) {
        ws.data.socket.destroy();
      },
    },
  });
  return { token, origin: app.url.origin, close: () => app.stop(true) };
}

export async function guestConnection(link: Link, port: number, local = port) {
  assert(Number.isSafeInteger(port) && port > 0);
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    const ws = new WebSocket(link.origin + "/" + port, {
      headers: { Authorization: "Bearer " + link.token },
    });
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      socket.on("data", (chunk) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(chunk));
      });
      socket.resume();
    };
    ws.onmessage = ({ data }) => socket.write(Buffer.from(data));
    ws.onclose = () => socket.end();
    ws.onerror = () => socket.destroy();
    socket.on("error", () => socket.destroy());
    socket.on("close", () => ws.close());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(local, "127.0.0.1", resolve);
  });
  return server;
}
