import { journalCaught } from "../journal";
import {
  assertDescendsFromAny,
  candidateBases,
  checkpointRef,
  checkpointStart,
  commitCoauthorTrailers,
  commitSessionTrailer,
  sessionTrailer,
  commitIdentityEnv,
  type RepositoryId,
} from "../core";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  lstatSync,
  renameSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  defaultGitExec,
  GitCommandError,
  gitFailureReason,
  relayAccess,
  runGitHubGit,
} from "../git";
import {
  RunnerCommandSchema,
  type RunnerCommand,
  type RunnerRepositoryCommand,
  type RunnerRepositoryCommandResult,
  type RunPublication,
} from "../runner-protocol";

type WorkCommand = Extract<RunnerCommand, { type: "run" | "review" | "checks" }>;
type NetworkOperation = {
  operation: "clone" | "fetch";
  remoteUrl: string;
  token: null;
  cwd: string;
  dest?: string;
  refspec?: string;
  filter?: string;
  objects?: string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
};

export type RunnerHandOver = { bundle: Buffer; sha: string };

export class RepositoryTimeoutError extends Error {
  constructor(
    readonly command: string,
    readonly minutes: number,
    repository?: RepositoryId,
  ) {
    super(
      `git ${command}${repository ? " for " + repository : ""} timed out after ${minutes} minutes`,
    );
  }
}

const queues = new Map<string, Promise<unknown>>();

export function createRunnerRepositories(options: {
  root: string;
  home: string;
  readUrl(command: WorkCommand): Promise<string>;
  timeout?: (ms: number) => AbortSignal;
  networkGit?: (input: NetworkOperation) => Promise<void>;
  snapshotFilter?: string;
  agentHome?: string;
}) {
  if (![options.root, options.home].every(isAbsolute))
    throw new Error("Runner repository paths must be absolute");
  mkdirSync(options.root, { recursive: true, mode: 0o700 });
  const info = statSync(options.root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Runner repository cache must be private");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: options.home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const localEnv = { ...env, GIT_NO_LAZY_FETCH: "1" };
  const repositoryRoot = realpathSync(options.root);
  function serialize<T>(
    repository: RepositoryId,
    operation: (mirror: string) => Promise<T>,
  ): Promise<T> {
    const key = join(
      repositoryRoot,
      `${createHash("sha256").update(repository.toLowerCase()).digest("hex")}.git`,
    );
    const previous = queues.get(key) ?? Promise.resolve();
    const pending = previous
      .catch((caughtError1) => {
        journalCaught(caughtError1, "runner-repositories.serialize", null);
        return undefined;
      })
      .then(() => operation(key))
      .catch((error: unknown) => {
        if (error instanceof RepositoryTimeoutError)
          throw new RepositoryTimeoutError(error.command, error.minutes, repository);
        if (error instanceof GitCommandError)
          throw new Error(
            `git ${commandName(error.args)} for ${repository}: ${gitFailureReason("", error).replace(/https?:\/\/[^\s]+/gi, "[redacted]")}`,
          );
        throw error;
      });
    queues.set(key, pending);
    void pending
      .finally(() => {
        if (queues.get(key) === pending) queues.delete(key);
      })
      .catch((caughtError2) => {
        journalCaught(caughtError2, "runner-repositories.serialize.finally", null);
        return undefined;
      });
    return pending;
  }
  function parse(input: WorkCommand): WorkCommand {
    const command = RunnerCommandSchema.parse(input);
    if (command.type !== "run" && command.type !== "review" && command.type !== "checks")
      throw new Error("Repository work command is required");
    return command;
  }
  function commandName(args: string[]) {
    let index = 0;
    while (["--git-dir", "-C", "-c"].includes(args[index]!)) index += 2;
    return args[index]!;
  }
  async function bounded<T>(
    command: string,
    parent: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ) {
    const minutes = command === "clone" || command === "fetch" ? 30 : 5;
    const timeout = (options.timeout ?? AbortSignal.timeout)(minutes * 60_000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const result = await run(signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      parent?.throwIfAborted();
      if (timeout.aborted) throw new RepositoryTimeoutError(command, minutes);
      throw error;
    }
  }
  const network = (input: NetworkOperation) =>
    bounded(input.operation, input.signal, (signal) =>
      (options.networkGit ?? runGitHubGit)({ ...input, signal }),
    );
  const execute = defaultGitExec();
  const invoke = (args: string[], parent?: AbortSignal) =>
    bounded(
      commandName(args),
      parent,
      async (signal) =>
        (
          await execute(
            ["-c", "core.hooksPath=/dev/null", "-c", "transfer.fsckObjects=true", ...args],
            {
              cwd: options.root,
              env: localEnv,
              signal,
            },
          )
        ).stdout,
    );
  function spawnGit(
    args: string[],
    input: { stdin?: string; env?: Record<string, string>; signal?: AbortSignal } = {},
  ) {
    return bounded(commandName(args), input.signal, async (signal) => {
      const child = Bun.spawn(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", ...args], {
        cwd: options.root,
        env: { ...localEnv, ...input.env },
        stdin: input.stdin === undefined ? "ignore" : new TextEncoder().encode(input.stdin),
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { code, stdout, stderr };
    });
  }
  async function firstParentCommits(
    mirror: string,
    head: string,
    excluded: string[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    return (
      await invoke(
        ["--git-dir", mirror, "rev-list", "--reverse", "--first-parent", head, ...excluded],
        signal,
      )
    )
      .trim()
      .split("\n")
      .filter(Boolean);
  }
  async function readCommit(mirror: string, commit: string, signal?: AbortSignal) {
    const raw = await invoke(["--git-dir", mirror, "cat-file", "commit", commit], signal);
    const split = raw.indexOf("\n\n");
    const headers = (split === -1 ? raw : raw.slice(0, split)).split("\n");
    const person = (role: "author" | "committer") => {
      const line = headers.find((header) => header.startsWith(`${role} `));
      const match = line && /^\S+ (.*) <([^>]*)> (\d+ [+-]\d{4})$/.exec(line);
      if (!match) throw new Error(`Runner candidate commit ${commit} has no ${role}`);
      return { name: match[1]!, email: match[2]!, date: match[3]! };
    };
    return {
      author: person("author"),
      committer: person("committer"),
      message: split === -1 ? "" : raw.slice(split + 2),
    };
  }
  async function mergedTree(
    mirror: string,
    base: string,
    onto: string,
    head: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const merged = await spawnGit(
      [
        "--git-dir",
        mirror,
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        `--merge-base=${base}`,
        onto,
        head,
      ],
      { signal },
    );
    const [tree, ...files] = merged.stdout.split("\0").filter(Boolean);
    if (merged.code === 1) throw new CandidateRebaseConflict(files);
    if (merged.code !== 0 || !tree || !/^[a-f0-9]{40}$/.test(tree))
      throw new Error(`Runner candidate rebase failed: ${merged.stderr.trim()}`);
    return tree;
  }
  async function sameTree(mirror: string, tree: string, commit: string) {
    return tree === (await invoke(["--git-dir", mirror, "rev-parse", `${commit}^{tree}`])).trim();
  }
  async function writeCommit(
    mirror: string,
    commit: {
      tree: string;
      parent: string;
      message: string;
      author: { name: string; email: string; date: string };
      committer: { name: string; email: string; date?: string };
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const { author, committer } = commit;
    const created = await spawnGit(
      ["--git-dir", mirror, "commit-tree", commit.tree, "-p", commit.parent, "-F", "-"],
      {
        stdin: commit.message,
        env: {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_AUTHOR_DATE: author.date,
          GIT_COMMITTER_NAME: committer.name,
          GIT_COMMITTER_EMAIL: committer.email,
          ...(committer.date ? { GIT_COMMITTER_DATE: committer.date } : {}),
        },
        signal,
      },
    );
    const sha = created.stdout.trim();
    if (created.code !== 0 || !/^[a-f0-9]{40}$/.test(sha))
      throw new Error(`Runner candidate rebase failed: ${created.stderr.trim()}`);
    return sha;
  }
  async function squash(
    mirror: string,
    commits: string[],
    range: { base: string; onto: string; head: string; title?: string },
    committer: { name: string; email: string } | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const tree = await mergedTree(mirror, range.base, range.onto, range.head, signal);
    if (await sameTree(mirror, tree, range.onto)) return range.onto;
    const originals = await Promise.all(commits.map((sha) => readCommit(mirror, sha, signal)));
    const subjects = originals.map((commit) => commit.message.split("\n", 1)[0]!.trim());
    const coauthors = new Set(originals.flatMap(({ message }) => commitCoauthorTrailers(message)));
    const session = originals.map(({ message }) => commitSessionTrailer(message)).findLast(Boolean);
    const trailers = [
      ...[...coauthors].map((trailer) => `Co-authored-by: ${trailer}`),
      ...(session ? [sessionTrailer(session)] : []),
    ];
    return writeCommit(
      mirror,
      {
        tree,
        parent: range.onto,
        message: `${[range.title ?? subjects[0]!, subjects.join("\n"), trailers.join("\n")]
          .filter(Boolean)
          .join("\n\n")}\n`,
        author: originals[0]!.author,
        committer: committer ?? originals.at(-1)!.committer,
      },
      signal,
    );
  }
  async function replay(
    mirror: string,
    head: string,
    excluded: string[],
    onto: string,
    title: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const commits = await firstParentCommits(mirror, head, excluded, signal);
    const [commit] = commits;
    if (!commit) return onto;
    const base = `${commit}^`;
    if (commits.length > 1)
      return squash(mirror, commits, { base, onto, head, title }, undefined, signal);
    const tree = await mergedTree(mirror, base, onto, commit, signal);
    if (await sameTree(mirror, tree, onto)) return onto;
    return writeCommit(
      mirror,
      { tree, parent: onto, ...(await readCommit(mirror, commit, signal)) },
      signal,
    );
  }
  /* Why: Git reads a missing delta base from the address stored in a partial clone, and the relay
   * has a new address each time.
   */
  async function read(
    mirror: string,
    remoteUrl: string,
    wanted: { refspec?: string; objects?: string[] },
    signal?: AbortSignal,
  ) {
    const origin = relayAccess(remoteUrl)?.remoteUrl ?? remoteUrl;
    await invoke(["--git-dir", mirror, "config", "remote.origin.url", origin], signal);
    // Why: Without the mirror's own filter each refresh downloads every file of the history again.
    const filter = wanted.objects
      ? ""
      : (
          await invoke(
            ["--git-dir", mirror, "config", "--default", "", "remote.origin.partialclonefilter"],
            signal,
          )
        ).trim();
    await network({
      operation: "fetch",
      remoteUrl,
      token: null,
      cwd: options.root,
      dest: mirror,
      ...wanted,
      ...(filter ? { filter } : {}),
      env,
      signal,
    });
  }
  async function sync(mirror: string, remoteUrl: string, signal?: AbortSignal) {
    let exists = false;
    try {
      const directory = lstatSync(mirror);
      if (
        !directory.isDirectory() ||
        directory.uid !== process.getuid?.() ||
        (directory.mode & 0o7777) !== 0o700
      )
        throw new Error("Unsafe runner mirror");
      try {
        exists =
          (
            await invoke(["--git-dir", mirror, "rev-parse", "--is-bare-repository"], signal)
          ).trim() === "true";
      } catch (caughtError3) {
        signal?.throwIfAborted();
        if (caughtError3 instanceof RepositoryTimeoutError) throw caughtError3;
        journalCaught(caughtError3, "runner-repositories.sync.trim", null);
      }
      if (!exists) rmSync(mirror, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "runner-repositories.sync.lstatSync",
        null,
        "optional file may be absent",
      );
    }
    if (exists) await read(mirror, remoteUrl, {}, signal);
    else {
      const destination = join(options.root, `clone-${randomUUID()}.git`);
      try {
        await network({
          operation: "clone",
          remoteUrl,
          token: null,
          cwd: options.root,
          dest: destination,
          filter: "blob:none",
          env,
          signal,
        });
        signal?.throwIfAborted();
        if (
          (
            await invoke(["--git-dir", destination, "rev-parse", "--is-bare-repository"], signal)
          ).trim() !== "true"
        )
          throw new Error("Runner clone is not a bare repository");
        chmodSync(destination, 0o700);
        signal?.throwIfAborted();
        renameSync(destination, mirror);
      } finally {
        rmSync(destination, { recursive: true, force: true });
      }
    }
    signal?.throwIfAborted();
    chmodSync(mirror, 0o700);
  }
  async function prefetch(
    mirror: string,
    tips: string[],
    fetch: (objects: string[]) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    await fetchMissingObjects(
      (args) => spawnGit(["--git-dir", mirror, ...args], { signal }),
      tips.map((tip) => [`--max-count=${SNAPSHOT_BLOB_COMMITS}`, tip]),
      fetch,
      signal,
    );
  }
  async function filteredSnapshot(
    mirror: string,
    bundle: string,
    blobs: string,
    refs: string[],
    tips: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    await invoke(
      [
        "--git-dir",
        mirror,
        ...NO_ATTRIBUTES,
        "bundle",
        "create",
        bundle,
        `--filter=${options.snapshotFilter ?? "blob:none"}`,
        ...refs,
      ],
      signal,
    );
    chmodSync(bundle, 0o600);
    if (statSync(bundle).size > 536_870_912) throw new Error("Runner snapshot exceeds size limit");
    const objects = new Set<string>();
    for (const tip of tips)
      for (const object of (
        await invoke(
          [
            "--git-dir",
            mirror,
            "rev-list",
            "--objects",
            "--no-object-names",
            `--max-count=${SNAPSHOT_BLOB_COMMITS}`,
            tip,
          ],
          signal,
        )
      ).split("\n"))
        if (object) objects.add(object);
    const typed = await spawnGit(
      ["--git-dir", mirror, "cat-file", "--batch-check=%(objecttype) %(objectname)"],
      { stdin: `${[...objects].join("\n")}\n`, signal },
    );
    if (typed.code !== 0) throw new Error(`Runner snapshot blob list failed: ${typed.stderr}`);
    const list = typed.stdout
      .split("\n")
      .filter((line) => line.startsWith("blob "))
      .map((line) => line.slice(5));
    const prefix = join(options.root, `blobs-${randomUUID()}`);
    const packed = await spawnGit(
      ["--git-dir", mirror, ...NO_ATTRIBUTES, "pack-objects", "-q", prefix],
      {
        stdin: list.length ? `${list.join("\n")}\n` : "",
        signal,
      },
    );
    const hash = packed.stdout.trim();
    try {
      if (packed.code !== 0 || !/^[a-f0-9]{40,64}$/.test(hash))
        throw new Error(`Runner snapshot blob pack failed: ${packed.stderr.trim()}`);
      renameSync(`${prefix}-${hash}.pack`, blobs);
    } finally {
      for (const suffix of [".pack", ".idx", ".rev"])
        rmSync(`${prefix}-${hash}${suffix}`, { force: true });
    }
    chmodSync(blobs, 0o600);
    if (statSync(blobs).size > 536_870_912)
      throw new Error("Runner snapshot blobs exceed size limit");
  }
  async function bundled(
    mirror: string,
    head: string,
    excluded: string,
    signal?: AbortSignal,
  ): Promise<RunnerHandOver> {
    const id = randomUUID();
    const ref = `refs/paws/checkpoint-${id}`;
    const path = join(options.root, `hand-over-${id}.bundle`);
    await invoke(["--git-dir", mirror, "update-ref", ref, head], signal);
    try {
      await invoke(
        [
          "--git-dir",
          mirror,
          ...NO_ATTRIBUTES,
          "bundle",
          "create",
          "--quiet",
          path,
          ref,
          "--not",
          excluded,
        ],
        signal,
      );
      return { bundle: readFileSync(path), sha: head };
    } finally {
      rmSync(path, { force: true });
      await invoke(["--git-dir", mirror, "update-ref", "-d", ref]);
    }
  }
  return {
    async prepare(
      input: WorkCommand,
      signal?: AbortSignal,
    ): Promise<{ mirror: string; bundle: string; blobs?: string }> {
      const command = parse(input);
      return serialize(command.repository.id, async (mirror) => {
        signal?.throwIfAborted();
        const remoteUrl = await options.readUrl(command);
        signal?.throwIfAborted();
        await sync(mirror, remoteUrl, signal);
        const base = (
          await invoke(
            [
              "--git-dir",
              mirror,
              "rev-parse",
              "--verify",
              `${command.repository.baseSha}^{commit}`,
            ],
            signal,
          )
        ).trim();
        if (base !== command.repository.baseSha) throw new Error("Assigned base is unavailable");
        const main = command.repository.mainSha;
        if (
          main &&
          (
            await invoke(["--git-dir", mirror, "rev-parse", "--verify", `${main}^{commit}`], signal)
          ).trim() !== main
        )
          throw new Error("Assigned main is unavailable");
        const restore = command.type === "run" ? command.restoreCheckpoint : undefined;
        if (restore) {
          const hidden = checkpointRef(restore.branch);
          await invoke(["check-ref-format", hidden], signal);
          await read(mirror, remoteUrl, { refspec: `+${hidden}:${hidden}` }, signal);
          signal?.throwIfAborted();
          const saved = (
            await invoke(
              ["--git-dir", mirror, "rev-parse", "--verify", `${hidden}^{commit}`],
              signal,
            )
          ).trim();
          if (saved !== restore.sha) throw new Error("Assigned checkpoint is unavailable");
          await checkpointStart(
            (args) => invoke(["--git-dir", mirror, ...args], signal),
            saved,
            main ? [base, main] : [base],
          );
        }
        const snapshot = join(
          options.root,
          `snapshot-${createHash("sha256").update(command.id).digest("hex")}.bundle`,
        );
        const blobs = snapshot.replace(/\.bundle$/, ".pack");
        const ref = `refs/heads/paws-snapshot-${createHash("sha256").update(command.id).digest("hex")}`;
        const tips = [base, ...(main ? [main] : []), ...(restore ? [restore.sha] : [])];
        await prefetch(
          mirror,
          tips,
          (objects) => read(mirror, remoteUrl, { objects }, signal),
          signal,
        );
        signal?.throwIfAborted();
        try {
          const mainRef = `${ref}-main`;
          const checkpointHead = `${ref}-checkpoint`;
          const refs = [ref, ...(main ? [mainRef] : []), ...(restore ? [checkpointHead] : [])];
          try {
            await invoke(["--git-dir", mirror, "update-ref", ref, base], signal);
            if (main) await invoke(["--git-dir", mirror, "update-ref", mainRef, main], signal);
            if (restore)
              await invoke(
                ["--git-dir", mirror, "update-ref", checkpointHead, restore.sha],
                signal,
              );
            signal?.throwIfAborted();
            let filtered = false;
            try {
              await filteredSnapshot(mirror, snapshot, blobs, refs, tips, signal);
              filtered = true;
            } catch (error) {
              signal?.throwIfAborted();
              rmSync(snapshot, { force: true });
              rmSync(blobs, { force: true });
              if (error instanceof RepositoryTimeoutError) throw error;
              journalCaught(error, "runner-repositories.prepare.filteredSnapshot", null);
              console.warn(
                JSON.stringify({
                  event: "runner_snapshot_filter_failed",
                  commandId: command.id,
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            }
            if (!filtered) {
              await invoke(
                ["--git-dir", mirror, ...NO_ATTRIBUTES, "bundle", "create", snapshot, ...refs],
                signal,
              );
              chmodSync(snapshot, 0o600);
              if (statSync(snapshot).size > 536_870_912)
                throw new Error("Runner snapshot exceeds size limit");
            }
            signal?.throwIfAborted();
            return { mirror, bundle: snapshot, ...(filtered ? { blobs } : {}) };
          } finally {
            await invoke(["--git-dir", mirror, "update-ref", "-d", ref]);
            if (main) await invoke(["--git-dir", mirror, "update-ref", "-d", mainRef]);
            if (restore) await invoke(["--git-dir", mirror, "update-ref", "-d", checkpointHead]);
          }
        } catch (error) {
          rmSync(snapshot, { force: true });
          rmSync(blobs, { force: true });
          throw error;
        }
      });
    },
    // Why: Rebuilds a candidate on what the branch holds now, after Paws answered that it moved.
    async rebaseCandidate(
      input: WorkCommand,
      candidate: { bundle: Buffer; sha: string; onto: string },
      signal?: AbortSignal,
    ): Promise<RunnerHandOver> {
      const command = parse(input);
      if (command.type !== "run") throw new Error("Only a run can publish a candidate");
      if (![candidate.sha, candidate.onto].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
        throw new Error("Invalid runner candidate");
      return serialize(command.repository.id, async (mirror) => {
        const git = (args: string[]) => invoke(["--git-dir", mirror, ...args], signal);
        const remoteUrl = await options.readUrl(command);
        await sync(mirror, remoteUrl, signal);
        const path = join(options.root, `candidate-${randomUUID()}.bundle`);
        writeFileSync(path, candidate.bundle, { mode: 0o600, flag: "wx" });
        try {
          await git(["bundle", "verify", path]);
          const heads = (await git(["bundle", "list-heads", path])).trim().split("\n");
          const head = heads.length === 1 ? heads[0]!.split(" ")[1] : undefined;
          if (!head || !/^(HEAD|refs\/paws\/checkpoint-[a-f0-9-]{36})$/.test(head))
            throw new Error("Runner candidate bundle must hold one head");
          await git(["fetch", "--no-tags", path, head]);
        } finally {
          rmSync(path, { force: true });
        }
        const sha = (await git(["rev-parse", "FETCH_HEAD"])).trim();
        if (sha !== candidate.sha)
          throw new Error("Runner candidate commit does not match its bundle");
        const assigned = [
          command.repository.baseSha,
          ...(command.repository.mainSha ? [command.repository.mainSha] : []),
        ];
        const tip = (await git(["rev-parse", "--verify", `${candidate.onto}^{commit}`])).trim();
        // Why: Paws takes a candidate only on its assigned base or main, so the tip needs one.
        await assertDescendsFromAny(git, assigned, tip);
        const bases = await candidateBases(git, command.repository.baseSha);
        // Why: `sync` just read main, whose commits belong to other people.
        const main = await git(["for-each-ref", "--format=%(objectname)", "refs/heads/main"]);
        const excluded = [
          ...bases,
          ...assigned.slice(1),
          ...(main.trim() ? [main.trim()] : []),
          tip,
        ];
        await prefetch(
          mirror,
          [command.repository.baseSha, tip],
          (objects) => read(mirror, remoteUrl, { objects }, signal),
          signal,
        );
        const replayed = await replay(
          mirror,
          sha,
          excluded.map((base) => `^${base}`),
          tip,
          command.pullRequestDraft?.title,
          signal,
        );
        // Why: A branch that already holds every change is handed over as it is.
        return bundled(mirror, replayed, replayed === tip ? `${tip}^@` : tip, signal);
      });
    },
    async rebase(
      input: RunnerRepositoryCommand,
      readUrl: string,
      handOver: (rebased: RunnerHandOver) => Promise<Exclude<RunPublication, { state: "waiting" }>>,
      signal?: AbortSignal,
    ): Promise<RunnerRepositoryCommandResult> {
      const command = RunnerCommandSchema.parse(input);
      if (command.type !== "rebase") throw new Error("Repository rebase command is required");
      await invoke(["check-ref-format", `refs/heads/${command.branch}`], signal);
      const agentHome = options.agentHome ?? "/var/lib/paws-agent";
      if (repositoryRoot === agentHome || repositoryRoot.startsWith(`${agentHome}/`))
        throw new Error("Runner rebase worktree cannot be under the agent's home");
      return serialize(command.repository, async (mirror) => {
        signal?.throwIfAborted();
        await sync(mirror, readUrl, signal);
        for (const [name, sha] of [
          ["head", command.head],
          ["main", command.main],
        ] as const) {
          const found = await spawnGit(
            ["--git-dir", mirror, "rev-parse", "--verify", "--quiet", `${sha}^{commit}`],
            { signal },
          );
          if (found.stdout.trim() !== sha)
            return {
              outcome: "failed",
              reason: `The ${name} commit ${sha} is not in the repository.`,
            };
        }
        await prefetch(
          mirror,
          [command.head, command.main],
          (objects) => read(mirror, readUrl, { objects }, signal),
          signal,
        );
        const worktree = join(repositoryRoot, `rebase-${randomUUID()}`);
        try {
          await invoke(
            ["--git-dir", mirror, "worktree", "add", "--quiet", "--detach", worktree, command.head],
            signal,
          );
          const { GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL } = commitIdentityEnv(command.bot);
          const commits = await firstParentCommits(
            mirror,
            command.head,
            [`^${command.main}`],
            signal,
          );
          const upToDate =
            (
              await spawnGit(
                ["--git-dir", mirror, "merge-base", "--is-ancestor", command.main, command.head],
                { signal },
              )
            ).code === 0;
          let squashed: string | null = null;
          if (commits.length > 1 && !upToDate) {
            try {
              const base = (
                await invoke(
                  ["--git-dir", mirror, "merge-base", command.main, command.head],
                  signal,
                )
              ).trim();
              squashed = await squash(
                mirror,
                commits,
                {
                  base,
                  onto: command.main,
                  head: command.head,
                  ...(command.title ? { title: command.title } : {}),
                },
                { name: GIT_COMMITTER_NAME!, email: GIT_COMMITTER_EMAIL! },
                signal,
              );
            } catch (error) {
              if (error instanceof CandidateRebaseConflict)
                return {
                  outcome: "conflict",
                  files: error.files.filter((file) => file.length <= 1024).slice(0, 1000),
                };
              signal?.throwIfAborted();
              journalCaught(error, "runner-repositories.rebase.squash", null);
              return {
                outcome: "failed",
                reason: `Rebase failed: ${error instanceof Error ? error.message : String(error)}`,
              };
            }
          }
          if (squashed === null) {
            const rebased = await spawnGit(
              [
                "-C",
                worktree,
                "-c",
                "rerere.enabled=false",
                "-c",
                "commit.gpgSign=false",
                "rebase",
                "--no-autostash",
                command.main,
              ],
              {
                env: {
                  GIT_COMMITTER_NAME: GIT_COMMITTER_NAME!,
                  GIT_COMMITTER_EMAIL: GIT_COMMITTER_EMAIL!,
                },
                signal,
              },
            );
            if (rebased.code !== 0) {
              const unmerged = await spawnGit(
                ["-C", worktree, "diff", "--name-only", "--diff-filter=U", "-z"],
                { signal },
              );
              await spawnGit(["-C", worktree, "rebase", "--abort"]);
              const files = unmerged.stdout
                .split("\0")
                .filter((file) => file && file.length <= 1024);
              if (files.length) return { outcome: "conflict", files: files.slice(0, 1000) };
              return {
                outcome: "failed",
                reason: `Rebase failed: ${rebased.stderr.trim() || `git exited ${rebased.code}`}`,
              };
            }
          }
          const head =
            squashed ?? (await invoke(["-C", worktree, "rev-parse", "HEAD"], signal)).trim();
          await invoke(["-C", worktree, "merge-base", "--is-ancestor", command.main, head], signal);
          const answer = await handOver(await bundled(mirror, head, command.main, signal));
          if (answer.state === "published") return { outcome: "rebased", head: answer.head };
          return {
            outcome: "failed",
            reason:
              answer.state === "moved"
                ? `The branch ${command.branch} moved from ${command.head}.`
                : `Push failed: ${answer.message}`,
          };
        } finally {
          await invoke(["--git-dir", mirror, "worktree", "remove", "--force", worktree]).catch(
            (caughtError) =>
              journalCaught(caughtError, "runner-repositories.rebase.worktreeRemove", null),
          );
          rmSync(worktree, { recursive: true, force: true });
          await invoke(["--git-dir", mirror, "worktree", "prune"]).catch((caughtError) =>
            journalCaught(caughtError, "runner-repositories.rebase.worktreePrune", null),
          );
        }
      });
    },
  };
}
export { checkpointRef };

const NO_ATTRIBUTES = ["-c", "attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904"];
const SNAPSHOT_BLOB_COMMITS = 200;
const PREFETCH_BATCH = 1_000;

export async function fetchMissingObjects(
  git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
  ranges: string[][],
  fetch: (objects: string[]) => Promise<void>,
  signal?: AbortSignal,
): Promise<string[]> {
  const missing = new Set<string>();
  for (const range of ranges) {
    const listed = await git([
      "rev-list",
      "--objects",
      "--no-object-names",
      "--missing=print",
      ...range,
    ]);
    if (listed.code !== 0) throw new Error(`Runner prefetch list failed: ${listed.stderr.trim()}`);
    for (const line of listed.stdout.split("\n"))
      if (line.startsWith("?")) missing.add(line.slice(1));
  }
  const objects = [...missing];
  for (let start = 0; start < objects.length; start += PREFETCH_BATCH) {
    await fetch(objects.slice(start, start + PREFETCH_BATCH));
    signal?.throwIfAborted();
  }
  return objects;
}

export class CandidateRebaseConflict extends Error {
  readonly files: string[];
  constructor(files: string[]) {
    super("The candidate conflicts with the branch on GitHub");
    this.name = "CandidateRebaseConflict";
    this.files = files;
  }
}
