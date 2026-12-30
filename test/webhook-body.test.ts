import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createSourceWebhookRoute } from "../src/source-wiring";
import { receiver } from "./source-context";
import { readWebhookBody } from "../src/webhook-body";
import { postGitHubWebhook } from "./github-host";

const secret = "synthetic-webhook-body-secret";
const now = 1_700_000_000_000;

type Endpoint = {
  name: string;
  limit: number;
  payload: string;
  headers: (payload: string) => Record<string, string>;
  handle: (request: Request, secret: string | null) => Promise<Response>;
};

function endpoints(): [Endpoint, Endpoint] {
  return [
    {
      name: "github",
      limit: 25 * 1024 * 1024,
      payload: JSON.stringify({ zen: "京都 🐕" }),
      headers: (body) => ({
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
        "x-github-delivery": "body-delivery",
        "x-github-event": "ping",
      }),
      handle: (request, key) => postGitHubWebhook(request, key, { async accept() {} }),
    },
    {
      name: "linear",
      limit: 1024 * 1024,
      payload: JSON.stringify({ webhookTimestamp: now, organizationId: "org-1", title: "京都 🐕" }),
      headers: (body) => ({
        "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
        "linear-delivery": "body-delivery",
      }),
      handle: (request, key) =>
        createSourceWebhookRoute({
          source: "linear",
          receive: receiver(key, now),
          workspaceFor: async () => "workspace",
          plugin: async () => new Response(null, { status: 200 }),
          setCursor: async () => {},
          now: () => now,
        })(request),
    },
  ];
}

test("GitHub body reader saturation leaves Linear and internal capacity available", async () => {
  const [github, linear] = endpoints();
  const controller = new AbortController();
  const delivery = (
    endpoint: Endpoint,
    body: string | ReadableStream<Uint8Array> = endpoint.payload,
  ) =>
    endpoint.handle(
      new Request(`https://paws.example/webhooks/${endpoint.name}`, {
        method: "POST",
        headers: endpoint.headers(endpoint.payload),
        signal: controller.signal,
        body,
      }),
      secret,
    );
  const pending = Array.from({ length: 16 }, () =>
    delivery(github, new ReadableStream<Uint8Array>()),
  );
  try {
    const [overflow, linearResult, internalResult] = await Promise.all([
      delivery(github),
      delivery(linear),
      readWebhookBody(new Request("https://paws.example", { method: "POST", body: "{}" }), 1024),
    ]);
    expect([overflow.status, linearResult.status, internalResult]).toEqual([
      503,
      200,
      Buffer.from("{}"),
    ]);
  } finally {
    controller.abort();
    await Promise.all(pending);
  }
  expect((await Promise.all(pending)).map(({ status }) => status)).toEqual(Array(16).fill(408));
});

for (const name of ["github", "linear"]) {
  async function withEndpoint(run: (endpoint: Endpoint) => Promise<void>) {
    await run(endpoints().find((endpoint) => endpoint.name === name)!);
  }

  test(`${name} rejects malformed signatures without consuming the request body`, async () => {
    await withEndpoint(async (endpoint) => {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads++;
            controller.enqueue(new Uint8Array(64));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const headers = endpoint.headers(endpoint.payload);
      const signature = Object.keys(headers).find((key) => key.includes("signature"))!;
      headers[signature] = "invalid";
      const request = new Request(`https://paws.example/webhooks/${name}`, {
        method: "POST",
        headers,
        body,
      });
      expect((await endpoint.handle(request, secret)).status).toBe(401);
      expect(reads).toBe(0);
      await body.cancel();
    });
  });

  test(`${name} rejects declared oversized bodies before reading`, async () => {
    await withEndpoint(async (endpoint) => {
      let reads = 0;
      const request = new Request(`https://paws.example/webhooks/${name}`, {
        method: "POST",
        headers: {
          ...endpoint.headers(endpoint.payload),
          "content-length": String(endpoint.limit + 1),
        },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              reads++;
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      });
      expect((await endpoint.handle(request, secret)).status).toBe(413);
      expect(reads).toBe(0);
    });
  });

  test(`${name} stops and cancels an oversized streamed body`, async () => {
    await withEndpoint(async (endpoint) => {
      let chunks = 0;
      let cancelled = false;
      const chunk = new Uint8Array(64 * 1024);
      const request = new Request(`https://paws.example/webhooks/${name}`, {
        method: "POST",
        headers: endpoint.headers(endpoint.payload),
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (chunks++ < endpoint.limit / chunk.length + 2) controller.enqueue(chunk);
              else controller.close();
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      });
      expect((await endpoint.handle(request, secret)).status).toBe(413);
      expect(chunks).toBe(endpoint.limit / chunk.length + 1);
      expect(cancelled).toBe(true);
    });
  });

  test(`${name} verifies exact raw UTF-8 bytes across arbitrary chunk boundaries`, async () => {
    await withEndpoint(async (endpoint) => {
      const bytes = Buffer.from(endpoint.payload);
      let offset = 0;
      const request = new Request(`https://paws.example/webhooks/${name}`, {
        method: "POST",
        headers: endpoint.headers(endpoint.payload),
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset < bytes.length) controller.enqueue(bytes.subarray(offset, ++offset));
            else controller.close();
          },
        }),
      });
      expect((await endpoint.handle(request, secret)).status).toBe(200);
    });
  });
}

test("an oversized delivery has no inbox or confirmation effects", async () => {
  const [github] = endpoints();
  const calls: string[] = [];
  const result = await postGitHubWebhook(
    new Request("https://paws.example/webhooks/github", {
      method: "POST",
      body: github.payload,
      headers: { ...github.headers(github.payload), "content-length": String(github.limit + 1) },
    }),
    secret,
    {
      async accept() {
        calls.push("accept");
      },
      async confirmed() {
        calls.push("confirm");
      },
    },
  );
  expect(result.status).toBe(413);
  expect(calls).toEqual([]);
});
