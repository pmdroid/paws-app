import { agentRunner } from "../plugins";
import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  RUNNER_SKILL_BUNDLE_LIMIT,
  RunnerSkillManifestSchema,
  runnerSkillPath,
  tarModes,
  type RunnerInstalledSkill,
  type RunnerSkill,
} from "../runner-protocol";

type Refused = { name: string; version: string; sha256: string; at: number; error?: string };
type State = {
  desired: RunnerSkill[];
  refused: Refused[];
  folders: Record<string, string>;
};

const VERSIONS = ".paws-skills/versions";

const REFUSED_RETRY_MS = 10 * 60_000;

export type RunnerSkillInstallerOptions = {
  root: string;
  homes?: readonly string[];
  download(skill: RunnerSkill): Promise<Uint8Array>;
  onError?(error: Error): void;
  now?: () => number;
};

export function createRunnerSkillInstaller(options: RunnerSkillInstallerOptions) {
  const agentHomes = options.homes ?? ["/var/lib/paws-agent"];
  const now = options.now ?? Date.now;
  const bundles = join(options.root, "bundles");
  const statePath = join(options.root, "state.json");
  mkdirSync(bundles, { recursive: true, mode: 0o700 });
  let state = readState();
  const holds = new Map<string, { home: string; folder?: string }>();
  let syncing: Promise<void> | undefined;
  let queued: readonly RunnerSkill[] | undefined;
  function report(error: unknown) {
    options.onError?.(error instanceof Error ? error : new Error("Runner skill install failed."));
  }
  function readState(): State {
    try {
      const saved = JSON.parse(readFileSync(statePath, "utf8")) as State;
      return { ...saved, folders: saved.folders ?? {} };
    } catch (error) {
      journalCaught(error, "skills.readState.parse", null, "optional file may be absent");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
      return { desired: [], refused: [], folders: {} };
    }
  }
  function saveState() {
    const partial = `${statePath}.${randomUUID()}.partial`;
    writeFileSync(partial, JSON.stringify(state), { mode: 0o600 });
    renameSync(partial, statePath);
  }
  const unpackedName = (sha256: string) => `${sha256}.modes`;
  const bundlePath = (sha256: string) => join(bundles, unpackedName(sha256));

  async function fetchBundle(skill: RunnerSkill) {
    if (existsSync(bundlePath(skill.sha256))) return;
    const bytes = await options.download(skill);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.byteLength !== skill.sizeBytes || sha256 !== skill.sha256)
      throw new Error(
        `Skill ${skill.name} ${skill.version} failed its checksum and was not installed.`,
      );
    const files = await new Bun.Archive(bytes).files();
    const modes = tarModes(bytes);
    const partial = join(bundles, `${skill.sha256}.${randomUUID()}.partial`);
    try {
      let size = 0;
      for (const [path, file] of files) {
        const safe = runnerSkillPath(path);
        if (safe === null) throw new Error(`Skill ${skill.name} has a file outside its folder.`);
        size += file.size;
        if (size > RUNNER_SKILL_BUNDLE_LIMIT)
          throw new Error(`Skill ${skill.name} is over the bundle limit.`);
        mkdirSync(dirname(join(partial, safe)), { recursive: true, mode: 0o700 });
        writeFileSync(join(partial, safe), new Uint8Array(await file.arrayBuffer()), {
          mode: privateMode(modes.get(path) ?? 0),
          flag: "wx",
        });
      }
      if (!existsSync(join(partial, "SKILL.md")))
        throw new Error(`Skill ${skill.name} has no SKILL.md.`);
      renameSync(partial, bundlePath(skill.sha256));
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
      throw error;
    }
  }

  /* Security: A directory under `home` that is ours to write: created for the owner, never a
   * symlink.
   */
  function ownedDirectory(home: string, relative: string): string {
    let path = home;
    for (const part of relative.split("/")) {
      path = join(path, part);
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        journalCaught(error, "skills.ownedDirectory.mkdirSync", null, "path may already exist");
      }
      if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a directory.`);
    }
    return path;
  }
  function copyTree(from: string, to: string) {
    mkdirSync(to, { mode: 0o700 });
    for (const entry of readdirSync(from)) {
      const source = join(from, entry);
      const target = join(to, entry);
      if (lstatSync(source).isDirectory()) copyTree(source, target);
      else {
        copyFileSync(source, target, constants.COPYFILE_EXCL);
        chmodSync(target, privateMode(lstatSync(source).mode));
      }
    }
  }
  function folderId(): string {
    const skills = state.desired.map((skill) => [skill.name, skill.sha256, skill.agents]);
    return createHash("sha256").update(JSON.stringify(skills)).digest("hex").slice(0, 32);
  }
  const foldersOf = (home: string) => join(home, VERSIONS);
  function buildFolder(home: string): void {
    const id = folderId();
    const target = join(ownedDirectory(home, VERSIONS), id);
    if (!existsSync(target)) {
      const name = `${id}.${randomUUID()}`;
      const staging = ownedDirectory(home, ".paws-skills");
      ownedDirectory(staging, name);
      try {
        for (const skill of state.desired)
          for (const agent of skill.agents) {
            const folder = agentRunner(agent)?.skillFolder;
            if (folder)
              copyTree(
                bundlePath(skill.sha256),
                join(ownedDirectory(staging, `${name}/${folder}`), skill.name),
              );
          }
        renameSync(join(staging, name), target);
      } finally {
        rmSync(join(staging, name), { recursive: true, force: true });
      }
    }
    state.folders[home] = id;
  }
  function pruneFolders(home: string): void {
    const keep = new Set(
      [...holds.values()].filter((hold) => hold.home === home).map((hold) => hold.folder),
    );
    const current = state.folders[home];
    if (current) keep.add(join(foldersOf(home), current));
    for (const entry of readdirSync(foldersOf(home), { withFileTypes: true }))
      if (!keep.has(join(foldersOf(home), entry.name)))
        rmSync(join(foldersOf(home), entry.name), { recursive: true, force: true });
  }

  function applyHome(home: string): void {
    if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) return;
    try {
      buildFolder(home);
      pruneFolders(home);
    } catch (error) {
      journalCaught(error, "skills.applyHome.buildFolder", null);
      report(error);
    }
    saveState();
  }
  function homes(): string[] {
    return agentHomes.filter((home) => existsSync(home));
  }

  async function apply(manifest: readonly RunnerSkill[]) {
    const desired: RunnerSkill[] = [];
    const refused: Refused[] = [];
    for (const skill of RunnerSkillManifestSchema.parse(manifest)) {
      const earlier = state.refused.find(
        (entry) => entry.name === skill.name && entry.sha256 === skill.sha256,
      );
      const previous = state.desired.find((entry) => entry.name === skill.name);
      const keepPrevious = () => {
        if (previous && existsSync(bundlePath(previous.sha256))) desired.push(previous);
      };
      if (earlier && earlier.at + REFUSED_RETRY_MS > now()) {
        refused.push(earlier);
        keepPrevious();
        continue;
      }
      try {
        await fetchBundle(skill);
        desired.push(skill);
      } catch (error) {
        journalCaught(error, "skills.apply.fetchBundle", null);
        report(error);
        refused.push({
          name: skill.name,
          version: skill.version,
          sha256: skill.sha256,
          at: now(),
          error: installError(error),
        });
        keepPrevious();
      }
    }
    state.desired = desired;
    state.refused = refused;
    saveState();
    for (const home of Object.keys(state.folders))
      if (!existsSync(home)) delete state.folders[home];
    for (const home of homes()) applyHome(home);
    const keep = new Set(desired.map((skill) => unpackedName(skill.sha256)));
    for (const entry of readdirSync(bundles))
      if (!keep.has(entry)) rmSync(join(bundles, entry), { recursive: true, force: true });
    saveState();
  }

  return {
    sync(manifest: readonly RunnerSkill[]): Promise<void> {
      if (syncing) {
        queued = manifest;
        return syncing;
      }
      syncing = (async () => {
        let next: readonly RunnerSkill[] | undefined = manifest;
        while (next) {
          queued = undefined;
          await apply(next);
          next = queued;
        }
      })().finally(() => {
        syncing = undefined;
      });
      return syncing;
    },
    /* Why: Called before a worker starts in `home`, so a new home has the skills before its first
     * run.
     */
    prepareHome(home: string): void {
      try {
        applyHome(home);
      } catch (error) {
        journalCaught(error, "skills.prepareHome.applyHome", null);
        report(error);
      }
    },
    hold(home: string, executionId: string): string | undefined {
      const held = holds.get(executionId);
      if (held?.home === home) return held.folder;
      const id = state.folders[home];
      const folder = id ? join(foldersOf(home), id) : undefined;
      holds.set(executionId, { home, ...(folder ? { folder } : {}) });
      return folder;
    },
    release(executionId: string): void {
      holds.delete(executionId);
    },
    installed(): RunnerInstalledSkill[] {
      const reported: RunnerInstalledSkill[] = state.refused.map(
        ({ name, version, sha256, error }) => ({
          name,
          version,
          sha256,
          status: "refused",
          ...(error ? { error } : {}),
        }),
      );
      for (const skill of state.desired) {
        if (reported.some((entry) => entry.name === skill.name)) continue;
        const behind = (home: string) => state.folders[home] !== folderId();
        const waiting = [...holds.values()].filter((hold) => behind(hold.home)).length;
        reported.push({
          name: skill.name,
          version: skill.version,
          sha256: skill.sha256,
          status: homes().some(behind) ? "pending" : "installed",
          ...(waiting ? { waiting } : {}),
        });
      }
      return reported;
    },
  };
}

function privateMode(mode: number): number {
  return mode & 0o111 ? 0o700 : 0o600;
}

function installError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (!message || /(?:^|\s)\/\S/.test(message))
    return "The skill could not be downloaded or unpacked.";
  return message.slice(0, 500);
}

export type RunnerSkillInstaller = ReturnType<typeof createRunnerSkillInstaller>;
