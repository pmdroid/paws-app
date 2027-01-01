import { spawnArgv } from "../../closeout-spec";
import { BrowserCheckFailure } from "./failure";
import {
  SYSTEM_PATHS,
  appPath,
  checkoutMounts,
  readOnly,
  runtimeMounts,
  type CheckRuntimes,
} from "./sandbox";

const INSTALL_SECONDS = 600;
const NETWORK_PATHS = [
  "/etc/ssl",
  "/etc/pki",
  "/etc/ca-certificates",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/host.conf",
  "/etc/nsswitch.conf",
  "/etc/gai.conf",
];

/* Security: The install step has a network, so it sees the checkout and public system files, but
 * no home folder, account or runner identity. Its processes end with it: none is left when the
 * app and the browser start. */
export function installSandboxArgs(cwd: string, bun: string, runtimes: CheckRuntimes): string[] {
  return [
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    ...readOnly([...SYSTEM_PATHS, ...NETWORK_PATHS]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/home",
    "--dir",
    "/tools",
    "--ro-bind",
    bun,
    "/tools/bun",
    ...runtimeMounts(runtimes),
    ...checkoutMounts(cwd),
    "--setenv",
    "HOME",
    "/home",
    "--setenv",
    "PATH",
    appPath(runtimes),
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "CI",
    "true",
    "--chdir",
    "/work",
  ];
}

export async function installApp(
  command: string,
  options: {
    cwd: string;
    bun: string;
    runtimes: CheckRuntimes;
    signal: AbortSignal;
    seconds?: number;
    name?: string;
  },
): Promise<void> {
  const { seconds = INSTALL_SECONDS, name = "install command" } = options;
  const ran = await spawnArgv(
    [
      "/usr/bin/bwrap",
      ...installSandboxArgs(options.cwd, options.bun, options.runtimes),
      "--",
      "/bin/sh",
      "-c",
      `exec 1>&2\n${command}`,
    ],
    options.cwd,
    { PATH: "/usr/bin:/bin" },
    seconds,
    undefined,
    0,
    { signal: options.signal, stderrTailBytes: 8192 },
  );
  options.signal.throwIfAborted();
  if (ran.timedOut)
    throw new BrowserCheckFailure(
      `The ${name} ran longer than ${seconds < 60 ? `${seconds} seconds` : `${Math.round(seconds / 6) / 10} minutes`}.`,
      ran.stderr,
    );
  if (!ran.started || ran.exitCode !== 0)
    throw new BrowserCheckFailure(
      ran.started
        ? `The ${name} failed with exit code ${ran.exitCode ?? "unknown"}.`
        : `The ${name} could not start.`,
      ran.stderr,
    );
}
