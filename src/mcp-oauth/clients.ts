import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";

/** What Paws needs to know about an MCP client before it shows the consent page. */
export interface McpClientInfo {
  clientId: string;
  kind: "cimd" | "registered";
  name: string;
  redirectUris: string[];
}

const MAX_METADATA_BYTES = 16 * 1024;
const METADATA_TIMEOUT_MS = 5_000;

const ClientMetadata = z.object({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  token_endpoint_auth_method: z.string().optional(),
});

/** A redirect URI Paws accepts for a public client: loopback HTTP or HTTPS, no fragment. */
export function acceptableRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash !== "" || url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isLoopback(url.hostname);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Whether `requested` is one of the client's redirect URIs. A loopback URI matches on any port,
 * as RFC 8252 lets native apps pick one; every other URI must match exactly.
 */
export function redirectAllowed(requested: string, registered: readonly string[]): boolean {
  if (!acceptableRedirect(requested)) return false;
  if (registered.includes(requested)) return true;
  const want = new URL(requested);
  if (want.protocol !== "http:" || !isLoopback(want.hostname)) return false;
  return registered.some((uri) => {
    const have = new URL(uri);
    return (
      have.protocol === "http:" &&
      have.hostname === want.hostname &&
      have.pathname === want.pathname &&
      have.search === want.search
    );
  });
}

export type FetchClientMetadata = (url: URL, signal: AbortSignal) => Promise<unknown>;

function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  return (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80") ||
    lower.startsWith("::ffff:")
  );
}

/**
 * Fetch a Client ID Metadata Document: HTTPS only, a public address, no redirects, five seconds
 * and 16 KiB at most. DNS can still change between the check and the fetch; the document is
 * public metadata, read without credentials, so the remaining risk is a request to the address.
 */
export const fetchClientMetadataDocument: FetchClientMetadata = async (url, signal) => {
  if (url.protocol !== "https:" || url.username || url.password || url.port)
    throw new Error("The client id must be a plain https URL.");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(privateAddress))
    throw new Error("The client id must resolve to a public address.");
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)]),
    headers: { accept: "application/json" },
  });
  if (response.status !== 200) throw new Error(`The client metadata answered ${response.status}.`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The client metadata is empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_METADATA_BYTES) throw new Error("The client metadata is too large.");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
};

/** Read and check a client's metadata document; null when it is not one Paws accepts. */
export async function clientFromMetadata(
  clientId: string,
  fetchMetadata: FetchClientMetadata,
  signal: AbortSignal,
): Promise<McpClientInfo | null> {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.pathname === "/" || url.hash) return null;
  let document: unknown;
  try {
    document = await fetchMetadata(url, signal);
  } catch {
    return null;
  }
  const parsed = ClientMetadata.safeParse(document);
  if (!parsed.success || parsed.data.client_id !== clientId) return null;
  if (
    parsed.data.token_endpoint_auth_method !== undefined &&
    parsed.data.token_endpoint_auth_method !== "none"
  )
    return null;
  const redirectUris = parsed.data.redirect_uris.filter(acceptableRedirect);
  if (redirectUris.length === 0) return null;
  return {
    clientId,
    kind: "cimd",
    name: parsed.data.client_name?.trim() || url.hostname,
    redirectUris,
  };
}
