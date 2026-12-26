import { loadRunnerControl, loadRuntime, type EnvSource } from "../config";
import {
  certificateCovers,
  loadPublicTls,
  loadRunnerCa,
  loadRunnerTls,
  publicTlsProxy,
  type PublicTls,
} from "./tls";

export type TlsRenewal = { publicTls: PublicTls | undefined; runnerTls: PublicTls | undefined };

export function validatePublicTls(source: EnvSource): PublicTls {
  if (source.PAWS_PUBLIC_DASHBOARD !== "1")
    throw new Error("Public HTTPS certificate validation requires the public dashboard.");
  const runtime = loadRuntime(source);
  if (runtime.configError !== null || runtime.publicUrl === null)
    throw new Error("Public HTTPS configuration is invalid.");
  return validatePublicTlsFiles({ ...source, PAWS_PUBLIC_URL: runtime.publicUrl });
}

export function validatePublicTlsFiles(source: EnvSource): PublicTls {
  const url = new URL(source.PAWS_PUBLIC_URL!);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error("Public HTTPS configuration is invalid.");
  const tls = loadPublicTls(source)!;
  if (!certificateCovers(tls.cert, url.href))
    throw new Error("Public HTTPS certificate does not match its hostname.");
  return tls;
}

export function validateTlsRenewal(source: EnvSource): TlsRenewal {
  const proxy = publicTlsProxy(source);
  const control = loadRunnerControl(source, loadRuntime(source).env);
  const localDashboard = source.PAWS_PUBLIC_DASHBOARD !== "1" && control?.enrollment;
  const publicTls = proxy
    ? undefined
    : localDashboard
      ? loadPublicTls(source)
      : validatePublicTls(source);
  if (control === null) return { publicTls, runnerTls: undefined };
  const runnerTls = loadRunnerTls(control, publicTls, proxy);
  loadRunnerCa(control.caPath, runnerTls);
  return { publicTls, runnerTls };
}

export async function reloadPublicTls(
  source: EnvSource,
  handlers: {
    reload: (pairs: TlsRenewal) => void | Promise<void>;
    rejected: (error: unknown) => void;
  },
): Promise<void> {
  let pairs: TlsRenewal;
  try {
    pairs = validateTlsRenewal(source);
  } catch (error) {
    handlers.rejected(error);
    return;
  }
  const reloaded = handlers.reload(pairs);
  if (reloaded instanceof Promise) await reloaded;
}
