import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import { publicAddress } from "../public-address";

const tailscale = new BlockList();
tailscale.addSubnet("100.64.0.0", 10, "ipv4");
tailscale.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

function tailnetAddress(ip: { address: string; family: number }) {
  if (ip.family === 4 && isIP(ip.address) === 4) return tailscale.check(ip.address, "ipv4");
  if (ip.family === 6 && isIP(ip.address) === 6) return tailscale.check(ip.address, "ipv6");
  return false;
}

export function webhookUrl(raw: string, { query = false } = {}): URL {
  if (raw.length > (query ? 2048 : 512)) throw new Error("Use a public HTTPS endpoint.");
  const url = new URL(raw);
  const host = url.hostname;
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username ||
    url.password ||
    (url.search && !query) ||
    url.hash ||
    isIP(host.replace(/^\[|\]$/g, "")) !== 0 ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ||
    /\.(?:localhost|local|internal|home|onion)$/.test(host)
  )
    throw new Error("Use a public HTTPS hostname on port 443, without credentials or a query.");
  return url;
}

type Resolve = (hostname: string) => Promise<{ address: string; family: number }[]>;
type PinnedPost = (url: URL, init: RequestInit) => Promise<Response>;
export type DeliveryTransport = { resolve?: Resolve; post?: PinnedPost };

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function signedHeaders(input: { id: string; timestamp: number; body: string; secret: string }) {
  const timestamp = String(Math.floor(input.timestamp / 1000));
  const signature = createHmac("sha256", input.secret)
    .update(`${timestamp}.${input.id}.${input.body}`)
    .digest("hex");
  return {
    "paws-webhook-id": input.id,
    "paws-webhook-timestamp": timestamp,
    "paws-webhook-signature": `v1=${signature}`,
  };
}

/* Why: A chat service gives out an address that carries its own key in the path or the query. With a
 * null secret the body goes there alone, without Paws' signed headers.
 */
export async function postWebhook(
  input: {
    url: string;
    id: string;
    timestamp: number;
    body: string;
    secret: string | null;
    challenge?: string;
    subscriptionId?: string;
    beforeSend?: () => Promise<boolean>;
    signal?: AbortSignal;
  },
  transport: DeliveryTransport = {},
) {
  const url = webhookUrl(input.url, { query: input.secret === null });
  if (Buffer.byteLength(input.body) > 8192)
    throw new Error("Webhook event exceeds its size limit.");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(input.id)) throw new Error("Invalid webhook event identity.");
  const deadline = AbortSignal.timeout(8000);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const resolve = transport.resolve ?? ((host) => lookup(host, { all: true }));
  const addresses = await abortable(resolve(url.hostname), signal);
  const address = addresses[0];
  const allowed = url.hostname.endsWith(".ts.net")
    ? (ip: { address: string; family: number }) => publicAddress(ip) || tailnetAddress(ip)
    : publicAddress;
  if (!address || addresses.length > 32 || !addresses.every(allowed))
    throw new Error("Webhook destination did not resolve exclusively to public addresses.");
  /* Security: Both the connection address and TLS identity are fixed from this lookup. Fetch
   * cannot re-resolve the hostname or pass the secret to a redirect.
   */
  const pinned = new URL(url);
  pinned.hostname = address.family === 6 ? `[${address.address}]` : address.address;
  const signed = input.secret === null ? {} : signedHeaders({ ...input, secret: input.secret });
  signal.throwIfAborted();
  if (input.beforeSend && !(await input.beforeSend()))
    throw new Error("Webhook delivery is no longer current.");
  signal.throwIfAborted();
  const options = {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      host: url.host,
      "content-type": "application/json",
      ...signed,
      ...(input.subscriptionId ? { "paws-webhook-subscription": input.subscriptionId } : {}),
      ...(input.challenge ? { "paws-webhook-challenge": input.challenge } : {}),
    },
    body: input.body,
    tls: {
      serverName: url.hostname,
      checkServerIdentity: (_host: string, certificate: PeerCertificate) =>
        checkServerIdentity(url.hostname, certificate),
    },
  } satisfies RequestInit & {
    tls: { serverName: string; checkServerIdentity: typeof checkServerIdentity };
  };
  const response = await (transport.post ?? fetch)(pinned, options);
  // Security: Never read, store, or echo a receiver-controlled response body.
  void response.body?.cancel().catch(() => undefined);
  if (input.challenge && response.headers.get("paws-webhook-challenge") !== input.challenge)
    throw new Error("Webhook destination did not acknowledge the test challenge.");
  return response.status;
}
