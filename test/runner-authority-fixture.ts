import { createHash } from "node:crypto";
import type { RunnerAuthority, RunnerCertificate } from "../src/runner-identity";

const DEFAULT_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
let sequence = 0;

function hexDigest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

/**
 * In-memory runner authority for non-TLS tests. Avoids spawning four `openssl` subprocesses
 * per runner enrollment while returning unique deterministic fingerprints and serials.
 */
export function createFakeRunnerAuthority(): RunnerAuthority {
  const id = ++sequence;
  const certificate = `-----BEGIN CERTIFICATE-----\nFAKE-PAWS-AUTHORITY-${id}\n-----END CERTIFICATE-----\n`;
  const fingerprint = hexDigest(`authority:${id}`);
  let issued = 0;
  return {
    certificate,
    fingerprint,
    async issue(
      csr: string,
      lifetimeMs = DEFAULT_LIFETIME_MS,
      now = Date.now(),
    ): Promise<RunnerCertificate> {
      if (!csr.includes("BEGIN CERTIFICATE REQUEST")) throw new Error("Invalid runner CSR");
      const serialNumber = ++issued;
      const serial = `${id.toString(16).padStart(8, "0")}${serialNumber.toString(16).padStart(8, "0")}`;
      const pem = `-----BEGIN CERTIFICATE-----\nFAKE-PAWS-RUNNER-${id}-${serialNumber}\n-----END CERTIFICATE-----\n`;
      return {
        pem,
        fingerprint: hexDigest(`cert:${id}:${serialNumber}:${csr}`),
        serial,
        notBefore: now - 60_000,
        notAfter: now + lifetimeMs,
      };
    },
  };
}

export function fakeRunnerCsr(label = "fixture"): string {
  const id = ++sequence;
  return `-----BEGIN CERTIFICATE REQUEST-----\nFAKE-PAWS-CSR-${label}-${id}\n-----END CERTIFICATE REQUEST-----\n`;
}
