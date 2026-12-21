import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Opaque bearer secrets: 32 random bytes. Only their SHA-256 is stored. */
export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function secretHash(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) compared in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const derived = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function sameSecret(received: string, expected: string): boolean {
  const left = Buffer.from(received);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Dynamically registered clients are stateless: the client id carries the client's name and
 * redirect URIs, signed with a host key, so an anonymous registration stores nothing. Paws
 * records the client only when a member consents to it.
 */
export interface RegisteredClient {
  name: string;
  redirectUris: string[];
}

const REGISTERED_PREFIX = "paws-dcr.";

export function signRegisteredClient(client: RegisteredClient, key: Buffer): string {
  const body = Buffer.from(JSON.stringify({ n: client.name, r: client.redirectUris })).toString(
    "base64url",
  );
  const mac = createHmac("sha256", key).update(body).digest("base64url");
  return `${REGISTERED_PREFIX}${body}.${mac}`;
}

export function readRegisteredClient(clientId: string, key: Buffer): RegisteredClient | null {
  if (!clientId.startsWith(REGISTERED_PREFIX) || clientId.length > 4096) return null;
  const [body, mac, extra] = clientId.slice(REGISTERED_PREFIX.length).split(".");
  if (body === undefined || mac === undefined || extra !== undefined) return null;
  const expected = createHmac("sha256", key).update(body).digest("base64url");
  if (!sameSecret(mac, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const { n, r } = value as { n?: unknown; r?: unknown };
    if (typeof n !== "string" || !Array.isArray(r) || !r.every((uri) => typeof uri === "string"))
      return null;
    return { name: n, redirectUris: r as string[] };
  } catch {
    return null;
  }
}
