import { readFile, readlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const SLOW = /^(?:nfs4?|cifs|smb3|smbfs|9p|ceph|afs|autofs|lustre|virtiofs|fuse(?:blk|\..+)?)$/;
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
  return mounts.split("\n").flatMap((line) => {
    const [place = "", source = ""] = line.split(" - ");
    const at = place
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    const kind = source.split(" ")[0] ?? "";
    // Why: A folder that was just read is on a disk that answers, and so is what it holds itself.
    return at && SLOW.test(kind) && !inside(folder, at) ? [at] : [];
  });
}

/* Invariant: Follows links one by one and stops before the first step onto one of these disks. */
export async function leadsTo(disks: readonly string[], path: string): Promise<boolean> {
  let at = path;
  for (let links = 0; disks.length > 0 && links < MAX_LINKS; links++) {
    if (disks.some((disk) => inside(at, disk))) return true;
    const next = await readlink(at).catch(() => null);
    if (next === null) return false;
    at = resolve(dirname(at), next);
  }
  return false;
}
