import { existsSync } from "node:fs";

export const readOnly = (paths: readonly string[]) =>
  paths.filter((path) => existsSync(path)).flatMap((path) => ["--ro-bind", path, path]);

/* Why: On Ubuntu, commands such as python3 and cc can be links through /etc/alternatives. */
export const SYSTEM_PATHS = [
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/sbin",
  "/etc/alternatives",
  "/etc/passwd",
  "/etc/group",
  "/etc/ld.so.cache",
];

/* Security: The runner runs git in the checkout after the check, so nothing in a sandbox may
 * change git's settings there. */
export const checkoutMounts = (cwd: string) => [
  "--bind",
  cwd,
  "/work",
  ...(existsSync(`${cwd}/.git`) ? ["--ro-bind", `${cwd}/.git`, "/work/.git"] : []),
];

export type CheckRuntimes = Readonly<{
  /* Why: Runtimes link to files beside their `bin` folder and hold absolute paths, so the folder
   * that has them all is mounted under its own name. */
  folder?: string;
  binPaths: readonly string[];
}>;

export const runtimeMounts = ({ folder }: CheckRuntimes) => (folder ? readOnly([folder]) : []);

export const appPath = ({ binPaths }: CheckRuntimes) =>
  [...binPaths, "/tools", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
