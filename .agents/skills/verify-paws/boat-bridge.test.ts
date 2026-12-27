import { expect, test } from "bun:test";
import { guestConnection, listeners } from "./boat-bridge";

test("the Boat guest can only reach the selected listener with its own proof credential", async () => {
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      return new Response(await req.text());
    },
  });
  const bridge = listeners([app.port!]);
  const connection = await guestConnection(
    { ...bridge, origin: bridge.origin.replace("http:", "ws:") },
    app.port!,
    0,
  );
  try {
    const address = connection.address();
    if (!address || typeof address === "string") throw Error("Missing address");
    const body = "hello".repeat(20000);
    const res = await fetch("http://127.0.0.1:" + address.port, { method: "POST", body });
    expect(await res.text()).toBe(body);
    for (const [port, token] of [
      [app.port, "wrong"],
      [1, bridge.token],
    ] as const) {
      const rejected = new WebSocket(bridge.origin.replace("http:", "ws:") + "/" + port, {
        headers: { Authorization: "Bearer " + token },
      });
      const result = await new Promise<string>((resolve) => {
        rejected.onopen = () => resolve("opened");
        rejected.onerror = () => resolve("denied");
      });
      rejected.close();
      expect(result).toBe("denied");
    }
  } finally {
    connection.close();
    await bridge.close();
    await app.stop(true);
  }
});
