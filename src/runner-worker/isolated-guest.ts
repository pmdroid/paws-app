import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { toolError } from "./tool-safety";

/* Security: Only root-owned installation files can be mounted into a check. A
 * same-UID agent must not swap a parent directory, package module or executable. */
export function trustedCheckInstall(path: string, tree = false): string {
  const full = realpathSync(path);
  const check = (entry: string) => {
    const info = lstatSync(entry);
    if (info.uid !== 0 || (info.mode & 0o022) !== 0 || info.isSymbolicLink())
      throw new Error("Check runtime must be a sealed system installation.");
    return info;
  };
  for (let parent = full; ; parent = dirname(parent)) {
    check(parent);
    if (dirname(parent) === parent) break;
  }
  if (tree) {
    const walk = (folder: string) => {
      for (const entry of readdirSync(folder)) {
        const entryPath = join(folder, entry);
        const stat = check(entryPath);
        if (stat.isDirectory()) walk(entryPath);
        else if (!stat.isFile()) throw new Error("Unsafe check runtime entry.");
      }
    };
    walk(full);
  }
  return full;
}

/* Security: A check may only run after the dedicated issue VM's previous
 * processes were stopped. Untagged same-UID processes are not trusted. */
export function assertIsolatedCheckGuest(marker: string, proc = "/proc", uid = process.getuid?.()) {
  const info = lstatSync(marker, { throwIfNoEntry: false });
  if (uid === undefined || uid === 0 || !info?.isFile() || info.uid !== 0 || info.mode & 0o022)
    throw toolError("shared_runner", "Isolated checks require a dedicated issue VM.");
  const unit = readFileSync(join(proc, String(process.pid), "cgroup"), "utf8").trim();
  if (!unit.includes("/paws-agent@") || !unit.endsWith(".service"))
    throw new Error("Isolated checks require a dedicated runner execution service.");
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      const status = readFileSync(join(proc, pid, "status"), "utf8");
      const uids = /^Uid:\s+(\d+)\s+(\d+)/m.exec(status);
      if (!uids || (Number(uids[1]) !== uid && Number(uids[2]) !== uid)) continue;
      const cgroup = readFileSync(join(proc, pid, "cgroup"), "utf8").trim();
      // Security: Only root moves a process into the daemon's service, so nothing a turn started is in it.
      if (cgroup.endsWith("/system.slice/paws-runner.service")) continue;
      if (cgroup.endsWith(`/user@${uid}.service/init.scope`)) {
        const executable = realpathSync(join(proc, pid, "exe"));
        if (executable.endsWith("/systemd")) {
          trustedCheckInstall(executable);
          continue;
        }
      }
      throw new Error("Another agent process is still running on the issue VM.");
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        (error as NodeJS.ErrnoException).code === "ESRCH"
      )
        continue;
      throw error;
    }
  }
}
