import { isIP } from "node:net";
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { EnvSource } from "../config";

export type PublicTls = { key: string; cert: string };

export function loadPublicTls(source: EnvSource): PublicTls | undefined {
  const keyPath = source.PAWS_TLS_KEY_PATH?.trim();
  const certPath = source.PAWS_TLS_CERT_PATH?.trim();
  if (!keyPath && !certPath) {
    if (source.PAWS_PUBLIC_DASHBOARD === "1")
      throw new Error("Public dashboard requires PAWS_TLS_KEY_PATH and PAWS_TLS_CERT_PATH");
    return undefined;
  }
  return readTlsPair(keyPath, certPath, "PAWS_TLS", "Public");
}

function readTlsPair(
  keyPath: string | undefined,
  certPath: string | undefined,
  variable: string,
  label: string,
): PublicTls {
  if (!keyPath || !certPath || !isAbsolute(keyPath) || !isAbsolute(certPath))
    throw new Error(`${variable}_KEY_PATH and ${variable}_CERT_PATH must both be absolute paths`);
  const keyFile = statSync(keyPath);
  if (!keyFile.isFile() || ![0o400, 0o600].includes(keyFile.mode & 0o777))
    throw new Error(
      `${label} TLS private key must be an owner-only readable file: chmod 600 ${keyPath}`,
    );
  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.publicKey.equals(createPublicKey(createPrivateKey(key))))
      throw new Error("mismatched");
    if (certificate.keyUsage && !certificate.keyUsage.includes("1.3.6.1.5.5.7.3.1"))
      throw new Error("unsupported server purpose");
    const now = Date.now();
    const validFrom = Date.parse(certificate.validFrom);
    const validTo = Date.parse(certificate.validTo);
    if (validFrom > now) throw new Error(`not valid until ${certificate.validFrom}`);
    if (validTo <= now) throw new Error(`expired on ${certificate.validTo}`);
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo))
      throw new Error("invalid validity dates");
  } catch (error) {
    throw new Error(
      `${label} TLS certificate and private key must be valid and match: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return { key, cert };
}

export function publicTlsProxy(source: EnvSource): boolean {
  const mode = source.PAWS_PUBLIC_TLS?.trim();
  if (!mode) return false;
  if (mode !== "proxy") throw new Error("PAWS_PUBLIC_TLS must be proxy or unset");
  if (
    !source.PAWS_RUNNER_ENROLLMENT_HOST?.trim() &&
    (source.PAWS_TLS_KEY_PATH?.trim() || source.PAWS_TLS_CERT_PATH?.trim())
  )
    throw new Error(
      "PAWS_PUBLIC_TLS=proxy uses PAWS_TLS_KEY_PATH and PAWS_TLS_CERT_PATH only with PAWS_RUNNER_ENROLLMENT_HOST",
    );
  return true;
}

const ENROLLMENT_TLS_REQUIRED =
  "An https PAWS_RUNNER_ENROLLMENT_URL needs PAWS_TLS_KEY_PATH and PAWS_TLS_CERT_PATH";

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/* Why: Without a public dashboard the pair belongs to the private address. The dashboard then uses it only under an HTTPS address of its own, and stays on plain loopback HTTP otherwise. */
export function loadLocalDashboardTls(source: EnvSource): PublicTls | undefined {
  const own = source.PAWS_PUBLIC_URL?.trim().startsWith("https:");
  return source.PAWS_RUNNER_ENROLLMENT_HOST?.trim() && !own ? undefined : loadPublicTls(source);
}

export function loadEnrollmentTls(
  source: EnvSource,
  enrollment: { url: string } | null,
): PublicTls | undefined {
  if (enrollment === null) return undefined;
  // Why: A plain HTTP address serves no certificate, so its listener needs no pair.
  if (new URL(enrollment.url).protocol === "http:") return undefined;
  const keyPath = source.PAWS_TLS_KEY_PATH?.trim();
  const certPath = source.PAWS_TLS_CERT_PATH?.trim();
  if (!keyPath && !certPath) throw new Error(ENROLLMENT_TLS_REQUIRED);
  const tls = readTlsPair(keyPath, certPath, "PAWS_TLS", "Public");
  if (!certificateCovers(tls.cert, enrollment.url))
    throw new Error(
      `HTTPS certificate does not cover ${new URL(enrollment.url).hostname} from PAWS_RUNNER_ENROLLMENT_URL.`,
    );
  return tls;
}

/* Why: Runners get this CA in place of their system roots, so a CA that did not sign the certificate they meet would lock out every VM. */
export function loadRunnerCa(caPath: string | null, tls: PublicTls | undefined): string | null {
  if (caPath === null) return null;
  if (!isAbsolute(caPath)) throw new Error("PAWS_RUNNER_CA_PATH must be an absolute path");
  let ca: X509Certificate;
  try {
    ca = new X509Certificate(readFileSync(caPath, "utf8"));
  } catch (error) {
    throw new Error("PAWS_RUNNER_CA_PATH must be a readable PEM certificate", { cause: error });
  }
  const served = tls?.cert.match(PEM_CERTIFICATE)?.map((pem) => new X509Certificate(pem));
  if (
    served &&
    !served.some(
      (certificate) =>
        certificate.fingerprint256 === ca.fingerprint256 ||
        (certificate.checkIssued(ca) && certificate.verify(ca.publicKey)),
    )
  )
    throw new Error("HTTPS certificate is not signed by the CA from PAWS_RUNNER_CA_PATH.");
  return ca.toString();
}

export function certificateCovers(cert: string, origin: string): boolean {
  const certificate = new X509Certificate(cert);
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, "");
  return (
    (isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname)) !== undefined
  );
}
