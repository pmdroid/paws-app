import { testTailnet, testTailnetV6, tailscalePlugin } from "../../test/network-fixture";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { postWebhook, webhookUrl } from "./transport";

const input = {
  url: "https://hooks.example.com/paws",
  id: "01KBRR0E8K80S42A8JVHFQM7ZB",
  timestamp: 1800000001000,
  body: JSON.stringify({ version: 1, type: "webhook.test" }),
  secret: "synthetic-subscriber-secret",
};
test("accepts only exact HTTPS public hostname destinations", () => {
  for (const url of [
    "http://hooks.example.com",
    "https://127.0.0.1",
    "https://[::1]",
    "https://test.localhost",
    "https://metaserver.internal",
    "https://abc",
    "https://person:key@hooks.example.com",
    "https://hooks.example.com:8080/",
    "https://hooks.example.com/?key=private",
    "https://hooks.example.com/#other",
  ])
    expect(() => webhookUrl(url)).toThrow();
  expect(webhookUrl(input.url).href).toBe(input.url);
});

test("refuses private, special, mapped, and mixed DNS answers before any POST", async () => {
  let sends = 0;
  const post = () => {
    sends++;
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  for (const [address, family] of [
    ["127.0.0.1", 4],
    ["10.205.0.3", 4],
    ["169.254.169.254", 4],
    ["100.64.0.1", 4],
    ["198.18.0.1", 4],
    ["203.0.113.23", 4],
    ["::ffff:8.8.8.8", 6],
    ["::1", 6],
    ["fd00::1", 6],
    ["64:ff9b::808:808", 6],
    ["2001:db8::1", 6],
    ["255.255.255.255", 4],
  ] as const) {
    await expect(
      postWebhook(input, {
        resolve: async () => [
          { address: "8.8.8.8", family: 4 },
          { address, family },
        ],
        post,
      }),
    ).rejects.toThrow();
  }
  expect(sends).toBe(0);
});

test("pins validated DNS and TLS name, signs actual bytes, refuses redirects and ignores remote content", async () => {
  const signature = createHmac("sha256", input.secret)
    .update(`1800000001.${input.id}.${input.body}`)
    .digest("hex");
  const post = (async (target: string | URL, init?: RequestInit) => {
    expect(target.toString()).toBe("https://8.8.8.8/paws");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("host")).toBe("hooks.example.com");
    expect(headers.get("paws-webhook-timestamp")).toBe("1800000001");
    expect(headers.get("paws-webhook-id")).toBe(input.id);
    expect(headers.get("paws-webhook-signature")).toBe(`v1=${signature}`);
    expect((init as { tls?: { serverName?: string } }).tls?.serverName).toBe("hooks.example.com");
    expect(init?.body).toBe(input.body);
    return new Response("untrusted receiver content", { status: 202 });
  }) as typeof fetch;
  expect(
    await postWebhook(input, {
      resolve: async (host) => {
        expect(host).toBe("hooks.example.com");
        return [{ address: "8.8.8.8", family: 4 }];
      },
      post,
    }),
  ).toBe(202);
});

test("delivers to a tailnet hostname only when every answer is a Tailscale address", async () => {
  const networks = [tailscalePlugin().addresses!];
  const tailnet = { ...input, url: `https://hoot.${testTailnet}/hooks` };
  const targets: string[] = [];
  const post = (async (target: string | URL) => {
    targets.push(target.toString());
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const answer = (addresses: [string, number][]) => async () =>
    addresses.map(([address, family]) => ({ address, family }));
  expect(
    await postWebhook(tailnet, { networks, resolve: answer([["100.92.102.4", 4]]), post }),
  ).toBe(204);
  expect(
    await postWebhook(tailnet, { networks, resolve: answer([[testTailnetV6, 6]]), post }),
  ).toBe(204);
  for (const addresses of [
    [["10.0.0.5", 4]],
    [["fd00::1", 6]],
    [
      ["100.92.102.4", 4],
      ["192.168.1.2", 4],
    ],
  ] as [string, number][][])
    await expect(
      postWebhook(tailnet, { networks, resolve: answer(addresses), post }),
    ).rejects.toThrow();
  await expect(
    postWebhook(input, { networks, resolve: answer([["100.92.102.4", 4]]), post }),
  ).rejects.toThrow();
  expect(targets).toEqual(["https://100.92.102.4/hooks", `https://[${testTailnetV6}]/hooks`]);
});

test("private webhook names and DNS answers must belong to the same network", async () => {
  const networks = [
    { label: "WireGuard", hosts: ["*.wg.internal"], ranges: ["10.8.0.0/24"] },
    tailscalePlugin().addresses!,
  ];
  const endpoint = { ...input, url: "https://hooks.wg.internal/path" };
  const post = async () => new Response(null, { status: 204 });
  const deliver = (address: string) =>
    postWebhook(endpoint, { networks, resolve: async () => [{ address, family: 4 }], post });
  expect(await deliver("10.8.0.12")).toBe(204);
  for (const address of ["127.0.0.1", "10.8.1.12", "100.92.102.4"])
    await expect(deliver(address)).rejects.toThrow();
});
