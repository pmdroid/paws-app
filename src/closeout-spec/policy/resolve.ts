import { journal, journalCaught } from "../../journal";
import {
  parseRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  type RepositoryProbe,
} from "../../repository-config";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  canonicalJson,
  policyCanonicalJson,
  sha256Hex,
  sha256Text,
  sortPolicyFiles,
} from "./canonical";
import { decodeUtf8, isRecord, parsePolicy, parseProbe } from "./document";
import { checkPathPatterns, isSlug, repoPath } from "./paths";
import type {
  PolicyFile,
  PolicyRule,
  ResolvedCommand,
  ResolvedEvidence,
  ResolvedPreview,
  ResolvedRequirement,
  ResolvedReview,
  ResolvedRule,
  ResolvedSetup,
  RerunPolicy,
  RetryPolicy,
  ReviewFirstPolicy,
} from "../types";

export const PUBLIC_POLICY_PATH = ".agents/closeout.yaml";

/** Decision warning code for keys the policy parser does not know and left out. */
export const UNKNOWN_POLICY_KEYS_CODE = "unknown-policy-keys";

/** Digests whose unknown keys this process already journaled: one line per policy digest. */
const journaledUnknownKeys = new Set<string>();

/** The decision warning for a policy with keys this parser does not know, if it has any. */
export function unknownKeysWarning(
  policy: Pick<TreePolicy, "unknownKeys">,
): { code: string; message: string } | undefined {
  if (policy.unknownKeys.length === 0) return undefined;
  return {
    code: UNKNOWN_POLICY_KEYS_CODE,
    message: `Ignored policy keys this Closeout does not know: ${policy.unknownKeys.join(", ")}. A newer runner applies them.`,
  };
}

/**
 * Most bytes of policy files Paws sends to the runner. A skill or a probe larger than this can
 * never reach it, so a probe past it fails the load. The policy bundle carries whole skill
 * directories, so this is a bundle budget rather than a per-file one: 45 KB was below a single
 * verified skill and blocked every item before Closeout could start.
 */
export const POLICY_MAX_BYTES = 4 * 1024 * 1024;

type TreeRead =
  | { status: "file"; bytes: Uint8Array }
  | { status: "missing" }
  | { status: "error"; message: string };

type TreeList = { ok: true; paths: string[] } | { ok: false; message: string };

type PolicyTree = {
  read(relativePath: string): TreeRead;
  listSkill(skillFile: string): TreeList;
  /** True when the path, or a directory on the way to it, is a symlink. */
  symlink(relativePath: string): boolean;
};

export type TreePolicy = {
  skillFiles: ReadonlyMap<string, Uint8Array>;
  /** Each rule's probe bytes by probe path. Their hashes are already in `files`. */
  probeFiles: ReadonlyMap<string, Uint8Array>;
  entryPath: string;
  digest: string;
  setup: ResolvedSetup[];
  items: ResolvedRequirement[];
  rules: ResolvedRule[];
  files: PolicyFile[];
  retry?: RetryPolicy;
  rerun?: RerunPolicy;
  review_first?: ReviewFirstPolicy;
  /** Keys the parser does not know, as `<file>:<JSON pointer>`. They were left out of the policy. */
  unknownKeys: string[];
};

export type TreeLoad =
  | { ok: true; absent: true }
  | { ok: true; absent: false; policy: TreePolicy }
  | { ok: false; message: string };

export function loadMemoryPolicy(files: ReadonlyMap<string, Uint8Array>): TreeLoad {
  return loadTree(memoryTree(files));
}

export function loadHomePolicy(home: string): TreeLoad {
  return loadTree(fsTree(home));
}

export function readRepositoryProbes(
  bytes: Uint8Array | null,
): { ok: true; probes?: RepositoryProbe[] } | { ok: false; message: string } {
  if (bytes === null) return { ok: true };
  const text = decodeUtf8(bytes);
  if (text === undefined)
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: not UTF-8 text` };
  const config = parseRepositoryConfig(text, "probes");
  if (config.error !== undefined) return { ok: false, message: config.error };
  return config.probes === undefined ? { ok: true } : { ok: true, probes: config.probes };
}

function loadTree(tree: PolicyTree): TreeLoad {
  const entry = tree.read(PUBLIC_POLICY_PATH);
  if (entry.status === "missing") return { ok: true, absent: true };
  if (entry.status === "error")
    return { ok: false, message: `${PUBLIC_POLICY_PATH}: ${entry.message}` };
  if (tree.symlink(REPOSITORY_CONFIG_PATH))
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH} is a symlink` };
  const config = tree.read(REPOSITORY_CONFIG_PATH);
  if (config.status === "error")
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: ${config.message}` };
  const repository = readRepositoryProbes(config.status === "file" ? config.bytes : null);
  if (!repository.ok) return repository;
  const state: WalkState = {
    tree,
    retry: undefined,
    rerun: undefined,
    reviewFirst: undefined,
    setup: [],
    items: [],
    rules: [],
    files: [],
    seenFiles: new Set<string>(),
    skillFiles: new Map(),
    probeFiles: new Map(),
    ids: new Set<string>(),
    unknownKeys: [],
  };
  const walked = walk(state, PUBLIC_POLICY_PATH, "", []);
  if (walked !== undefined) return { ok: false, message: walked };
  for (const [index, raw] of (repository.probes ?? []).entries()) {
    const probe = parseProbe(raw, index, state.unknownKeys);
    if (typeof probe === "string")
      return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: ${probe}` };
    const rule = resolveRule(state, probe);
    if (typeof rule === "string") return { ok: false, message: rule };
    state.rules.push(rule);
  }
  const rerun = checkRerun(state) ?? checkReviewFirst(state);
  if (rerun !== undefined) return { ok: false, message: `${PUBLIC_POLICY_PATH}: ${rerun}` };
  const skills = hashSkills(state);
  if (skills !== undefined) return { ok: false, message: skills };
  // Only the probe definitions from paws.yaml contribute to the policy identity.
  if (
    repository.probes !== undefined &&
    !state.files.some((file) => file.path === REPOSITORY_CONFIG_PATH)
  ) {
    state.files.push({
      path: REPOSITORY_CONFIG_PATH,
      sha256: sha256Text(canonicalJson({ probes: state.rules })),
    });
  }
  const files = sortPolicyFiles(state.files);
  const canonical = policyCanonicalJson({
    files,
    items: state.items,
    setup: state.setup,
    rules: state.rules,
    ...(state.retry !== undefined ? { retry: state.retry } : {}),
    ...(state.rerun !== undefined ? { rerun: state.rerun } : {}),
    ...(state.reviewFirst !== undefined ? { review_first: state.reviewFirst } : {}),
  });
  const policy: TreePolicy = {
    skillFiles: state.skillFiles,
    probeFiles: state.probeFiles,
    entryPath: PUBLIC_POLICY_PATH,
    digest: `sha256:${sha256Text(canonical)}`,
    setup: state.setup,
    items: state.items,
    rules: state.rules,
    files,
    unknownKeys: state.unknownKeys,
  };
  if (state.retry !== undefined) policy.retry = state.retry;
  if (state.rerun !== undefined) policy.rerun = state.rerun;
  if (state.reviewFirst !== undefined) policy.review_first = state.reviewFirst;
  if (state.unknownKeys.length > 0 && !journaledUnknownKeys.has(policy.digest)) {
    journaledUnknownKeys.add(policy.digest);
    journal(
      `closeout policy ${policy.digest} has keys this parser does not know, ignored: ${state.unknownKeys.join(", ")}`,
    );
  }
  return { ok: true, absent: false, policy };
}

type WalkState = {
  skillFiles: Map<string, Uint8Array>;
  probeFiles: Map<string, Uint8Array>;
  tree: PolicyTree;
  retry: RetryPolicy | undefined;
  rerun: RerunPolicy | undefined;
  reviewFirst: ReviewFirstPolicy | undefined;
  setup: ResolvedSetup[];
  items: ResolvedRequirement[];
  rules: ResolvedRule[];
  files: PolicyFile[];
  seenFiles: Set<string>;
  ids: Set<string>;
  unknownKeys: string[];
};

function walk(
  state: WalkState,
  path: string,
  prefix: string,
  stack: readonly string[],
): string | undefined {
  const safe = repoPath(path);
  if (safe === undefined) return `import path is not repository-relative: ${path}`;
  if (stack.includes(safe)) return `import cycle: ${[...stack, safe].join(" -> ")}`;
  const read = state.tree.read(safe);
  if (read.status === "missing") return `import is missing: ${safe}`;
  if (read.status === "error") return `${safe}: ${read.message}`;
  const text = decodeUtf8(read.bytes);
  if (text === undefined) return `${safe}: could not read the policy file`;
  const parsed = parsePolicy(text);
  if (!parsed.ok) return `${safe}: ${parsed.message}`;
  for (const key of parsed.unknownKeys) state.unknownKeys.push(`${safe}:${key}`);
  const document = parsed.document;
  if (prefix.length > 0 && document.retry !== undefined) {
    return "retry is only allowed on the entry policy";
  }
  if (prefix.length === 0) state.retry = document.retry;
  if (prefix.length > 0 && document.rerun !== undefined) {
    return "rerun is only allowed on the entry policy";
  }
  if (prefix.length === 0) state.rerun = document.rerun;
  if (prefix.length > 0 && document.review_first !== undefined) {
    return "review_first is only allowed on the entry policy";
  }
  if (prefix.length === 0) state.reviewFirst = document.review_first;
  if (prefix.length > 0 && document.setup !== undefined && document.setup.length > 0) {
    return "setup is only allowed on the entry policy";
  }
  if (!state.seenFiles.has(safe)) {
    state.seenFiles.add(safe);
    state.files.push({ path: safe, sha256: sha256Hex(read.bytes) });
  }
  const names = new Set<string>();
  const childStack = [...stack, safe];
  for (const entry of document.imports ?? []) {
    if (names.has(entry.as)) return `duplicate import name ${entry.as} in ${safe}`;
    names.add(entry.as);
    const childPrefix = prefix.length === 0 ? entry.as : `${prefix}/${entry.as}`;
    const nested = walk(state, entry.path, childPrefix, childStack);
    if (nested !== undefined) return nested;
  }
  if (prefix.length === 0) {
    for (const step of document.setup ?? []) {
      if (!isSlug(step.id)) return `invalid id ${step.id}`;
      if (state.ids.has(step.id)) return `duplicate requirement id ${step.id}`;
      state.ids.add(step.id);
      const paths = checkPathPatterns(step.paths ?? []);
      const except = checkPathPatterns(step.except ?? []);
      if (!except.ok) return except.message;
      if (!paths.ok) return paths.message;
      const resolved: ResolvedSetup = {
        id: step.id,
        kind: "setup",
        gate: "beforePR",
        exec: step.exec,
        timeoutSeconds: step.timeoutSeconds,
      };
      if (paths.paths.length > 0) resolved.paths = paths.paths;
      if (except.paths.length > 0) resolved.except = except.paths;
      state.setup.push(resolved);
    }
  }
  for (const raw of document.items ?? []) {
    if (!isSlug(raw.id)) return `invalid id ${raw.id}`;
    const id = prefix.length === 0 ? raw.id : `${prefix}/${raw.id}`;
    if (state.ids.has(id)) return `duplicate requirement id ${id}`;
    state.ids.add(id);
    if (raw.kind === "command") {
      const paths = checkPathPatterns(raw.paths ?? []);
      const except = checkPathPatterns(raw.except ?? []);
      if (!except.ok) return except.message;
      if (!paths.ok) return paths.message;
      const item: ResolvedCommand = {
        id,
        kind: "command",
        gate: "beforePR",
        exec: raw.exec,
        timeoutSeconds: raw.timeoutSeconds,
      };
      if (paths.paths.length > 0) item.paths = paths.paths;
      if (except.paths.length > 0) item.except = except.paths;
      if (raw.ci !== undefined) item.ci = raw.ci;
      if (raw.recheck === true) item.recheck = true;
      if (raw.since !== undefined) item.since = raw.since;
      if (raw.parallel !== undefined) item.parallel = raw.parallel;
      if (raw.fast === true) item.fast = true;
      if (raw.resources !== undefined) item.resources = raw.resources;
      if (raw.select !== undefined) {
        const fullOn = checkPathPatterns(raw.select.full_on ?? []);
        if (!fullOn.ok) return fullOn.message;
        const ciOnly = checkPathPatterns(raw.select.ci_only ?? []);
        if (!ciOnly.ok) return `select.ci_only: ${ciOnly.message}`;
        item.select = raw.select;
      }
      if (raw.dir !== undefined) item.dir = raw.dir;
      state.items.push(item);
      continue;
    }
    if (raw.kind === "evidence") {
      const paths = checkPathPatterns(raw.paths ?? []);
      const except = checkPathPatterns(raw.except ?? []);
      if (!except.ok) return except.message;
      if (!paths.ok) return paths.message;
      const item: ResolvedEvidence = {
        id,
        kind: "evidence",
        gate: "beforePR",
        media: raw.media ?? ["image", "video"],
        minimum: raw.minimum ?? 1,
      };
      if (raw.hint !== undefined) item.hint = raw.hint;
      if (raw.approval !== undefined) item.approval = raw.approval;
      if (paths.paths.length > 0) item.paths = paths.paths;
      if (except.paths.length > 0) item.except = except.paths;
      if (raw.recheck === true) item.recheck = true;
      state.items.push(item);
      continue;
    }
    if (raw.kind === "preview") {
      const paths = checkPathPatterns(raw.paths ?? []);
      const except = checkPathPatterns(raw.except ?? []);
      if (!except.ok) return except.message;
      if (!paths.ok) return paths.message;
      const item: ResolvedPreview = {
        id,
        kind: "preview",
        gate: "beforePR",
        approval: raw.approval,
      };
      if (raw.hint !== undefined) item.hint = raw.hint;
      if (paths.paths.length > 0) item.paths = paths.paths;
      if (except.paths.length > 0) item.except = except.paths;
      if (raw.recheck === true) item.recheck = true;
      state.items.push(item);
      continue;
    }
    const skill = repoPath(raw.skill);
    if (skill === undefined || !skill.endsWith("/SKILL.md")) {
      return `skill path is not a repository SKILL.md: ${raw.skill}`;
    }
    const skillFile = state.tree.read(skill);
    if (skillFile.status !== "file") return `skill is missing: ${skill}`;
    const paths = checkPathPatterns(raw.paths ?? []);
    const except = checkPathPatterns(raw.except ?? []);
    if (!except.ok) return except.message;
    if (!paths.ok) return paths.message;
    const item: ResolvedReview = {
      id,
      kind: "review",
      gate: "beforePR",
      skill,
      independence: {
        differentSession: raw.independence.differentSession,
        differentModel: raw.independence.differentModel,
      },
      failOn: raw.failOn,
    };
    if (raw.scope !== undefined) item.scope = raw.scope;
    if (raw.parallel !== undefined) item.parallel = raw.parallel;
    if (raw.minChangedLines !== undefined) item.minChangedLines = raw.minChangedLines;
    if (paths.paths.length > 0) item.paths = paths.paths;
    if (except.paths.length > 0) item.except = except.paths;
    if (raw.recheck === true) item.recheck = true;
    state.items.push(item);
  }
  return undefined;
}

function checkRerun(state: WalkState): string | undefined {
  for (const id of state.rerun?.conflict?.run ?? []) {
    const item = state.items.find((entry) => entry.id === id);
    if (item === undefined) return `rerun.conflict.run names ${id}, which is not a check`;
    if (item.kind !== "command" || "supported" in item) {
      return `rerun.conflict.run names ${id}, which is a ${item.kind} check, not a command`;
    }
  }
  return undefined;
}

function checkReviewFirst(state: WalkState): string | undefined {
  if (state.reviewFirst === undefined) return undefined;
  const fast = state.items.filter(
    (item) => item.kind === "command" && "fast" in item && item.fast === true,
  );
  if (fast.length === 0) return "review_first needs at least one fast command";
  if (fast.every((item) => item.paths !== undefined || item.except !== undefined))
    return "review_first needs at least one fast command without paths or except";
  for (const id of state.reviewFirst.since_reviews ?? []) {
    const item = state.items.find((entry) => entry.id === id);
    if (item === undefined) return `review_first.since_reviews names ${id}, which is not a check`;
    if (item.kind !== "review" || "supported" in item)
      return `review_first.since_reviews names ${id}, which is a ${item.kind} check, not a review`;
  }
  return undefined;
}

/**
 * The probe is read from the policy tree: the `origin/main` commit of the entry, or the local
 * or home policy root. Its hash joins `files`, so changing its bytes changes the digest.
 */
function resolveRule(state: WalkState, raw: PolicyRule): ResolvedRule | string {
  if (!isSlug(raw.id)) return `invalid id ${raw.id}`;
  if (state.ids.has(raw.id)) return `duplicate requirement id ${raw.id}`;
  state.ids.add(raw.id);
  const probe = repoPath(raw.probe);
  if (probe === undefined) return `probe path is not repository-relative: ${raw.probe}`;
  if (state.tree.symlink(probe)) return `probe is a symlink: ${probe}`;
  const read = state.tree.read(probe);
  if (read.status === "missing") return `probe is missing: ${probe}`;
  if (read.status === "error") return `${probe}: ${read.message}`;
  if (read.bytes.byteLength > POLICY_MAX_BYTES)
    return `probe is larger than ${POLICY_MAX_BYTES} bytes: ${probe}`;
  const paths = checkPathPatterns(raw.paths ?? []);
  const except = checkPathPatterns(raw.except ?? []);
  if (!except.ok) return except.message;
  if (!paths.ok) return paths.message;
  const sha256 = sha256Hex(read.bytes);
  state.probeFiles.set(probe, read.bytes);
  if (!state.seenFiles.has(probe)) {
    state.seenFiles.add(probe);
    state.files.push({ path: probe, sha256 });
  }
  const rule: ResolvedRule = {
    id: raw.id,
    probe,
    probeSha256: sha256,
    exec: raw.exec ?? ["bun"],
    summary: raw.summary,
    failOn: raw.failOn,
    onFail: raw.onFail ?? "fix",
  };
  if (paths.paths.length > 0) rule.paths = paths.paths;
  if (except.paths.length > 0) rule.except = except.paths;
  if (raw.recheck === true) rule.recheck = true;
  return rule;
}

function hashSkills(state: WalkState): string | undefined {
  const seen = new Set<string>();
  for (const item of state.items) {
    if (item.kind !== "review" || "supported" in item) continue;
    const listed = state.tree.listSkill(item.skill);
    if (!listed.ok) return listed.message;
    for (const path of listed.paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      const read = state.tree.read(path);
      if (read.status !== "file") return "could not read the policy file";
      state.files.push({ path, sha256: sha256Hex(read.bytes) });
      state.skillFiles.set(path, read.bytes);
    }
  }
  return undefined;
}

function memoryTree(files: ReadonlyMap<string, Uint8Array>): PolicyTree {
  return {
    read(relativePath) {
      const bytes = files.get(relativePath);
      if (bytes === undefined) return { status: "missing" };
      return { status: "file", bytes };
    },
    listSkill(skillFile) {
      const slash = skillFile.lastIndexOf("/");
      if (slash <= 0) return { ok: false, message: `skill is missing: ${skillFile}` };
      if (!files.has(skillFile)) return { ok: false, message: `skill is missing: ${skillFile}` };
      const prefix = `${skillFile.slice(0, slash)}/`;
      const paths: string[] = [];
      for (const path of files.keys()) {
        if (path.startsWith(prefix)) paths.push(path);
      }
      return { ok: true, paths };
    },
    symlink() {
      return false;
    },
  };
}

function fsTree(root: string): PolicyTree {
  const rootAbs = resolve(root);
  return {
    read(relativePath) {
      const absolute = inside(rootAbs, relativePath);
      if (absolute === undefined) return { status: "missing" };
      try {
        if (!statSync(absolute).isFile()) return { status: "missing" };
      } catch (caughtError1) {
        journalCaught(caughtError1, "resolve.read.isFile", null);
        return { status: "missing" };
      }
      try {
        return { status: "file", bytes: new Uint8Array(readFileSync(absolute)) };
      } catch (caughtError2) {
        journalCaught(
          caughtError2,
          "resolve.read.readFileSync",
          null,
          "optional file may be absent",
        );
        return { status: "error", message: "could not read the policy file" };
      }
    },
    listSkill(skillFile) {
      return listSkillFiles(rootAbs, skillFile);
    },
    symlink(relativePath) {
      if (repoPath(relativePath) === undefined) return false;
      let current = rootAbs;
      for (const segment of relativePath.split("/")) {
        current = join(current, segment);
        try {
          if (lstatSync(current).isSymbolicLink()) return true;
        } catch (caughtError5) {
          journalCaught(
            caughtError5,
            "resolve.symlink.lstatSync",
            null,
            "optional file may be absent",
          );
          return false;
        }
      }
      return false;
    },
  };
}

function inside(root: string, relativePath: string): string | undefined {
  if (repoPath(relativePath) === undefined) return undefined;
  const absolute = resolve(root, ...relativePath.split("/"));
  if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) return undefined;
  return absolute;
}

function listSkillFiles(root: string, skillFile: string): TreeList {
  const slash = skillFile.lastIndexOf("/");
  if (slash <= 0) return { ok: false, message: `skill is missing: ${skillFile}` };
  const dirAbs = inside(root, skillFile.slice(0, slash));
  if (dirAbs === undefined) return { ok: false, message: `skill is missing: ${skillFile}` };
  let dirStat;
  try {
    dirStat = lstatSync(dirAbs);
  } catch (caughtError3) {
    journalCaught(
      caughtError3,
      "resolve.listSkillFiles.lstatSync",
      null,
      "optional file may be absent",
    );
    return { ok: false, message: `skill is missing: ${skillFile}` };
  }
  if (dirStat.isSymbolicLink()) return { ok: false, message: `skill file is a symlink: ${dirAbs}` };
  if (!dirStat.isDirectory()) return { ok: false, message: `skill is missing: ${skillFile}` };
  const found: string[] = [];
  const stack = [dirAbs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (caughtError4) {
      journalCaught(
        caughtError4,
        "resolve.listSkillFiles.readdirSync",
        null,
        "optional file may be absent",
      );
      return { ok: false, message: "could not read the skill directory" };
    }
    for (const entry of entries) {
      const absolute = join(current, entry.name);
      if (entry.isSymbolicLink())
        return { ok: false, message: `skill file is a symlink: ${absolute}` };
      if (entry.isDirectory()) {
        stack.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, absolute);
      if (rel.startsWith(".."))
        return { ok: false, message: `skill file is a symlink: ${absolute}` };
      found.push(rel.split(sep).join("/"));
    }
  }
  return { ok: true, paths: found };
}

/** Queues imports, skills and probes. Probes are also added to `probes`, which are not YAML. */
export function enqueuePolicyPaths(
  value: unknown,
  pending: string[],
  probes: Set<string>,
  repositoryProbes?: RepositoryProbe[],
): void {
  if (!isRecord(value)) return;
  if (Array.isArray(value.imports)) {
    for (const entry of value.imports) {
      if (isRecord(entry) && typeof entry.path === "string") pending.push(entry.path);
    }
  }
  if (Array.isArray(value.items)) {
    for (const item of value.items) {
      if (isRecord(item) && typeof item.skill === "string") pending.push(item.skill);
    }
  }
  for (const { probe } of repositoryProbes ?? []) {
    if (typeof probe !== "string") continue;
    pending.push(probe);
    probes.add(probe);
  }
}
