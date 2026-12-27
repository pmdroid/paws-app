import { createServer, type Socket } from "node:net";

export async function forward(port: number, connect: () => Socket) {
  const proxy = createServer((socket) => {
    const upstream = connect();
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(port, "127.0.0.1", resolve);
  });
  return proxy;
}
