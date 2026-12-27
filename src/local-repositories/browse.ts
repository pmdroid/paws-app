import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { listLocalRepositoriesSteps, storedWorkspaceModeSteps, type Db } from "../db";
import { placeRefusal, refusalOf, refused } from "./folder-check";
import { isOn, leadsTo, readMounts, slowDisksBelow } from "./slow-disks";
import type { BrowsedFolder, BrowseResult } from "./types";

const MAX_FOLDERS = 500;
const PATIENCE_MS = 10_000;
const CLOSED = "Paws isn't allowed to open this folder.";
const ELSEWHERE = "This is on a network or shared disk. Open it to see if it is a Git folder.";
const SILENT = "This folder doesn't answer. It may be on a network disk that is away.";

// oxlint-disable-next-line no-control-regex
const UNREADABLE = /[\u0000-\u001f]/;

const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/* Security: The system's own error names the folder, so only its code goes on from here. */
function problemOf(error: unknown): string {
  const { code } = error as NodeJS.ErrnoException;
  if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG")
    return "Paws found no folder there.";
  if (code === "EACCES" || code === "EPERM") return CLOSED;
  return `Paws couldn't read this folder (${code ?? "unknown error"}).`;
}

// Why: Null for what is no folder or is gone by now. One such entry doesn't stop the list.
async function look(
  shown: string,
  name: string,
  uid: number | undefined,
  added: ReadonlySet<string>,
  slow: readonly string[] = [],
): Promise<BrowsedFolder | null> {
  try {
    if (isOn(slow, shown)) {
      const known = added.has(shown);
      const refusal = known ? null : ELSEWHERE;
      return { name, path: shown, open: true, git: known, refusal, added: known };
    }
    // Why: Whether such a link leads to a file or a folder shows only on the disk itself.
    if (await leadsTo(slow, shown)) return null;
    // Why: Paws adds only the real folder, so a link in the list stands for the place it leads to.
    const path = await realpath(shown);
    if (!(await stat(path)).isDirectory()) return null;
    const entry = { name, path, added: added.has(path) };
    const open = await access(path, constants.R_OK | constants.X_OK).then(
      () => true,
      () => false,
    );
    if (!open) return { ...entry, open, git: false, refusal: CLOSED };
    const reason = await placeRefusal(path, uid).catch(refusalOf);
    if (reason === "not_a_repository") return { ...entry, open, git: false, refusal: null };
    return { ...entry, open, git: true, refusal: reason && refused(reason).message };
  } catch {
    return null;
  }
}

/* Security: Lists the names of folders, never of files, and only to the owner of a Paws on the
 * owner's own computer. It starts no program and reads no file. What a Git folder holds is checked
 * when it is added.
 */
export function createFolderBrowser(options: {
  store: Db;
  home?: string | undefined;
  uid?: number | undefined;
  mounts?: (() => Promise<string>) | undefined;
  patienceMs?: number | undefined;
}) {
  const home = options.home ?? homedir();
  const mounts = options.mounts ?? readMounts;
  const waiting = new Set<string>();
  const uid = options.uid ?? process.getuid?.();

  async function open(asked: string) {
    const path = await realpath(asked);
    return { path, entries: await readdir(path, { withFileTypes: true }) };
  }

  async function list(workspaceId: string, asked: string | null): Promise<BrowseResult> {
    let found: Awaited<ReturnType<typeof open>>;
    try {
      // Why: In a container the user can have no home folder, and the list still has to start.
      found = await open(asked ?? home).catch((error: unknown) => {
        if (asked === null) return open("/");
        throw error;
      });
    } catch (error) {
      return { ok: false, message: problemOf(error) };
    }
    const { path } = found;
    const added = new Set(
      (await options.store.run((q) => listLocalRepositoriesSteps(q, workspaceId))).map(
        (folder) => folder.path,
      ),
    );
    const slow = slowDisksBelow(await mounts(), path);
    const names = found.entries
      // Why: Some file systems don't say the kind of an entry in the list.
      .filter(({ name }) => !name.startsWith(".") && !UNREADABLE.test(name))
      .filter((entry) => !entry.isFile())
      .map(({ name }) => name)
      .sort(byName.compare);
    const [folder, ...folders] = await Promise.all([
      look(path, basename(path) || "/", uid, added),
      ...names.slice(0, MAX_FOLDERS).map((name) => look(join(path, name), name, uid, added, slow)),
    ]);
    if (!folder) return { ok: false, message: "Paws found no folder there." };
    return {
      ok: true,
      folder,
      parent: path === "/" ? null : dirname(path),
      folders: folders.filter((entry) => entry !== null),
      more: names.length > MAX_FOLDERS,
    };
  }

  /* Invariant: A null path means the home folder of the user that Paws runs as. */
  return async function browse(workspaceId: string, asked: string | null): Promise<BrowseResult> {
    if ((await options.store.run(storedWorkspaceModeSteps)) !== "local")
      return {
        ok: false,
        message: "Only a Paws that runs without sign-in can list the folders of its computer.",
      };
    if (asked !== null && (!asked.startsWith("/") || UNREADABLE.test(asked)))
      return { ok: false, message: "Give the folder's full path, starting with /." };
    // Why: A second look at a folder that still doesn't answer would only keep another thread waiting.
    const key = asked ?? "";
    if (waiting.has(key)) return { ok: false, message: SILENT };
    const { promise: patience, resolve: giveUp } = Promise.withResolvers<BrowseResult>();
    const timer = setTimeout(() => {
      waiting.add(key);
      giveUp({ ok: false, message: SILENT });
    }, options.patienceMs ?? PATIENCE_MS);
    const listed = list(workspaceId, asked).finally(() => {
      clearTimeout(timer);
      waiting.delete(key);
    });
    return Promise.race([listed, patience]);
  };
}
