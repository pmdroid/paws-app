import { readFile, readlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";

const SLOW = /^(?:nfs4?|cifs|smb3|smbfs|9p|ceph|afs|autofs|lustre|virtiofs|fuse(?:\..+)?)$/;
const MAX_LINKS = 40;

export const readMounts = (): Promise<string> =>
  readFile("/proc/self/mountinfo", "utf8").catch(() => "");

const inside = (path: string, folder: string) =>
  path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

/* Why: Reading anything on a network disk that is away can wait forever, and each wait keeps one of
 * the few threads that all of Paws reads files with. The kernel's own list of disks says which places
 * those are without touching them.
 */
export function slowDisksBelow(mounts: string, folder: string): string[] {
  const slow: string[] = [];
  let around = { at: "", kind: "" };
  for (const line of mounts.split("\n")) {
    const [place = "", source = ""] = line.split(" - ");
    const at = place
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    const kind = source.split(" ")[0] ?? "";
    if (!at) continue;
    // Why: A folder that was just read is on a disk that answers, and so is what it holds itself.
    if (!inside(folder, at)) {
      if (SLOW.test(kind)) slow.push(at);
    } else if (at.length >= around.at.length) around = { at, kind };
  }
  // Why: Under an automounter each folder is a network disk that a look would connect.
  return around.kind === "autofs" ? [folder, ...slow] : slow;
}

export const isOn = (disks: readonly string[], path: string): boolean =>
  disks.some((disk) => inside(path, disk));

/* Invariant: Follows each link on the way, also those in the middle of a path, and stops before the
 * first step onto one of these disks. The folder that holds the entry is free of links.
 */
export async function leadsTo(disks: readonly string[], entry: string): Promise<boolean> {
  if (disks.length === 0) return false;
  let at = dirname(entry);
  let links = 0;
  const rest = [basename(entry)];
  for (let part = rest.shift(); part !== undefined; part = rest.shift()) {
    const next = resolve(at, part);
    if (isOn(disks, next)) return true;
    const target = part === ".." ? null : await readlink(next).catch(() => null);
    if (target === null) at = next;
    else if (++links > MAX_LINKS) return false;
    else {
      if (target.startsWith("/")) at = "/";
      rest.unshift(...target.split("/").filter((step) => step !== "" && step !== "."));
    }
  }
  return false;
}
