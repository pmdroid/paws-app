import { isIP } from "node:net";
import { join } from "node:path";
import type { EnvSource, PawsEnv } from "./env";
import type { PawsRole } from "./runtime";

export function loadRunnerControl(source: EnvSource, env: PawsEnv) {
  const hostname = source.PAWS_RUNNER_HOST?.trim();
  const rawUrl = source.PAWS_RUNNER_URL?.trim();
  const keyPath = source.PAWS_RUNNER_TLS_KEY_PATH?.trim();
  const certPath = source.PAWS_RUNNER_TLS_CERT_PATH?.trim();
  const enrollment = loadRunnerEnrollment(source, env);
  const caPath = source.PAWS_RUNNER_CA_PATH?.trim() || null;
  if (!hostname) {
    if (rawUrl || keyPath || certPath)
      throw new Error(
        "PAWS_RUNNER_URL, PAWS_RUNNER_TLS_KEY_PATH and PAWS_RUNNER_TLS_CERT_PATH require PAWS_RUNNER_HOST.",
      );
    if (enrollment || caPath)
      throw new Error(
        "PAWS_RUNNER_ENROLLMENT_HOST and PAWS_RUNNER_CA_PATH require PAWS_RUNNER_HOST.",
      );
    return null;
  }
  return {
    hostname: bindHost(hostname, "PAWS_RUNNER_HOST"),
    port: bindPort(source.PAWS_RUNNER_PORT ?? "8788", "PAWS_RUNNER_PORT"),
    url: rawUrl ? runnerOrigin(rawUrl, "PAWS_RUNNER_URL") : null,
    tls: keyPath || certPath ? { keyPath: keyPath ?? "", certPath: certPath ?? "" } : null,
    enrollment,
    caPath,
    root: runnerIdentityRoot(env.home),
  };
}

function loadRunnerEnrollment(source: EnvSource, env: PawsEnv) {
  const hostname = source.PAWS_RUNNER_ENROLLMENT_HOST?.trim();
  const rawUrl = source.PAWS_RUNNER_ENROLLMENT_URL?.trim();
  if (!hostname && !rawUrl) return null;
  if (!hostname || !rawUrl)
    throw new Error(
      "PAWS_RUNNER_ENROLLMENT_HOST and PAWS_RUNNER_ENROLLMENT_URL must be set together.",
    );
  const url = runnerOrigin(rawUrl, "PAWS_RUNNER_ENROLLMENT_URL");
  /* Why: An issue VM reaches the host through a relay, and Linux drops relayed packets to loopback unless route_localnet is on. */
  if (isLoopback(bindHost(hostname, "PAWS_RUNNER_ENROLLMENT_HOST")))
    throw new Error(
      "PAWS_RUNNER_ENROLLMENT_HOST must be an address issue VMs can reach, not loopback.",
    );
  if (isLoopback(new URL(url).hostname))
    throw new Error(
      "PAWS_RUNNER_ENROLLMENT_URL must name an address issue VMs can reach, not loopback.",
    );
  if (env.publicUrl !== null && URL.parse(env.publicUrl)?.origin === url)
    throw new Error(
      "PAWS_RUNNER_ENROLLMENT_URL must not be the dashboard's address from PAWS_PUBLIC_URL.",
    );
  return {
    hostname,
    port: bindPort(source.PAWS_RUNNER_ENROLLMENT_PORT ?? "8789", "PAWS_RUNNER_ENROLLMENT_PORT"),
    url,
  };
}

function bindHost(hostname: string, variable: string): string {
  if (
    !isIP(hostname) &&
    (hostname.length > 253 ||
      !hostname
        .split(".")
        .every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)))
  )
    throw new Error(`${variable} must be a hostname or IP address.`);
  return hostname;
}

function bindPort(value: string, variable: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`${variable} must be an integer from 0 to 65535.`);
  return port;
}

function isLoopback(hostname: string): boolean {
  const host = URL.parse(`https://${isIP(hostname) === 6 ? `[${hostname}]` : hostname}`)?.hostname;
  return /^(?:(?:.+\.)?localhost|127(?:\.\d+){3}|\[::1\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\])$/.test(
    host ?? "",
  );
}

function runnerIdentityRoot(home: string): string {
  return join(home, "secrets", "runner-identity");
}

export function loadRunnerRoles(
  source: EnvSource,
  env: PawsEnv,
  role: PawsRole,
  execution: string | undefined,
) {
  const control = loadRunnerControl(source, env);
  if (role !== "worker") return { listener: control, dispatch: control && { root: control.root } };
  const dispatches = control !== null || execution === "remote";
  return { listener: null, dispatch: dispatches ? { root: runnerIdentityRoot(env.home) } : null };
}

function runnerOrigin(value: string, variable: string): string {
  const url = URL.parse(value);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error(`${variable} must be an HTTPS origin.`);
  return url.origin;
}
