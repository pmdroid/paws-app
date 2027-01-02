import { journal, journalCaught } from "../../journal";
import {
  parseRepositoryConfig,
  REPOSITORY_CONFIG_PATH,
  type RepositoryProbe,
  type RepositorySetupItem,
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
import { decodeUtf8, isRecord, parsePolicy, parseProbe, yamlLine } from "./document";
import { checkAfter, earlyCommands } from "./after";
import { checkProfiles } from "./profiles";
import { checkPathPatterns, insideDir, isSlug, patternCovers, repoPath } from "./paths";
import type {
  PolicyFile,
  PolicyProfiles,
  PolicyRule,
  ResolvedCommand,
  ResolvedEvidence,
  ResolvedPreview,
  ResolvedRequirement,
  ResolvedReview,
  ResolvedVerify,
  ResolvedRule,
  ResolvedSetup,
  RerunPolicy,
  RetryPolicy,
  ReviewFirstPolicy,
} from "../types";
import { blockReason } from "../types";

export const PUBLIC_POLICY_PATH = ".agents/closeout.yaml";

export const UNKNOWN_POLICY_KEYS_CODE = "unknown-policy-keys";

const journaledUnknownKeys = new Set<string>();

export function unknownKeysWarning(
  policy: Pick<TreePolicy, "unknownKeys">,
): { code: string; message: string } | undefined {
  if (policy.unknownKeys.length === 0) return undefined;
  return {
    code: UNKNOWN_POLICY_KEYS_CODE,
    message: `Ignored policy keys this Closeout does not know: ${policy.unknownKeys.join(", ")}. A newer runner applies them.`,
  };
}

/* Why: Most bytes of policy files Paws sends to the runner. A skill or a probe larger than this
 * can never reach it, so a probe past it fails the load. The policy bundle carries whole skill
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
  symlink(relativePath: string): boolean;
};

export type TreePolicy = {
  skillFiles: ReadonlyMap<string, Uint8Array>;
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
  profiles?: PolicyProfiles;
  importFiles?: Record<string, string>;
  unknownKeys: string[];
};

/* Why: The fault is in `.agents/closeout.yaml` or what it names, unless `config` or `probes` says that it is
   in `.agents/paws.yaml`. `unreadable` is for the file itself, not for one that it names. */
export type PolicyFault = {
  ok: false;
  message: string;
  probes?: boolean;
  config?: true;
  unreadable?: boolean;
  unread?: true;
  unsupportedField?: string;
};

export type TreeLoad =
  | { ok: true; absent: true }
  | { ok: true; absent: false; policy: TreePolicy }
  | PolicyFault;

export function loadMemoryPolicy(files: ReadonlyMap<string, Uint8Array>): TreeLoad {
  return loadTree(memoryTree(files));
}

export function loadHomePolicy(home: string): TreeLoad {
  return loadTree(fsTree(home));
}

export function readRepositoryChecks(
  bytes: Uint8Array | null,
): { ok: true; probes?: RepositoryProbe[]; setup?: RepositorySetupItem[] } | PolicyFault {
  if (bytes === null) return { ok: true };
  const text = decodeUtf8(bytes);
  if (text === undefined)
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: not UTF-8 text`, config: true };
  const config = parseRepositoryConfig(text, "checks");
  if (config.error !== undefined) return { ok: false, message: config.error, config: true };
  const { probes, setup } = config;
  return { ok: true, ...(probes ? { probes } : {}), ...(setup ? { setup } : {}) };
}

function loadTree(tree: PolicyTree): TreeLoad {
  const entry = tree.read(PUBLIC_POLICY_PATH);
  if (entry.status === "missing") return { ok: true, absent: true };
  if (entry.status === "error")
    return { ok: false, message: `${PUBLIC_POLICY_PATH}: ${entry.message}` };
  if (tree.symlink(REPOSITORY_CONFIG_PATH))
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH} is a symlink`, config: true };
  const config = tree.read(REPOSITORY_CONFIG_PATH);
  if (config.status === "error")
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: ${config.message}`, config: true };
  const repository = readRepositoryChecks(config.status === "file" ? config.bytes : null);
  if (!repository.ok) return repository;
  const state: WalkState = {
    tree,
    retry: undefined,
    rerun: undefined,
    reviewFirst: undefined,
    profiles: undefined,
    setup: [],
    items: [],
    rules: [],
    files: [],
    seenFiles: new Set<string>(),
    skillFiles: new Map(),
    probeFiles: new Map(),
    ids: new Set<string>(),
    evidenceNames: [],
    importFiles: {},
    unknownKeys: [],
  };
  const walked = walk(state, PUBLIC_POLICY_PATH, "", []);
  if (walked !== undefined)
    return {
      ok: false,
      message: walked,
      ...blockReason({ unsupportedField: state.unsupportedField }),
    };
  for (const [index, raw] of (repository.probes ?? []).entries()) {
    const probe = parseProbe(raw, index, state.unknownKeys);
    if (typeof probe === "string")
      return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: ${probe}`, probes: true };
    const rule = resolveRule(state, probe);
    if (typeof rule === "string") return { ok: false, message: rule, probes: true };
    state.rules.push(rule);
  }
  const setup = resolveSetup(state, repository.setup ?? []);
  if (setup !== undefined)
    return { ok: false, message: `${REPOSITORY_CONFIG_PATH}: ${setup}`, config: true };
  const reviews = state.items.filter(
    (item): item is ResolvedReview => item.kind === "review" && !("supported" in item),
  );
  const selected = reviews.filter((item) => item.issueMatch && item.issueMatch !== "off");
  if (selected.length > 1)
    return {
      ok: false,
      message: `Only one review can judge issueMatch. Both ${selected.map(({ id }) => id).join(" and ")} enable it.`,
    };
  const judge = selected[0] ?? reviews[0];
  for (const review of reviews) review.issueMatch ??= review === judge ? "inform" : "off";
  const crossed =
    checkAfter(state.items, new Set(state.setup.map((step) => step.id))) ??
    checkRerun(state) ??
    checkReviewFirst(state) ??
    checkProfiles(state.items, state.profiles);
  if (crossed !== undefined) return { ok: false, message: `${PUBLIC_POLICY_PATH}: ${crossed}` };
  const unread = checkEvidenceNames(state);
  if (unread !== undefined) return { ok: false, message: unread };
  const skills = hashSkills(state);
  if (skills !== undefined) return { ok: false, message: skills };
  if (
    (repository.probes ?? repository.setup) !== undefined &&
    !state.files.some((file) => file.path === REPOSITORY_CONFIG_PATH)
  ) {
    state.files.push({
      path: REPOSITORY_CONFIG_PATH,
      sha256: sha256Text(
        canonicalJson({
          probes: state.rules,
          ...(state.setup.length > 0 ? { setup: state.setup } : {}),
        }),
      ),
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
    ...(state.profiles !== undefined ? { profiles: state.profiles } : {}),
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
  if (state.profiles !== undefined) policy.profiles = state.profiles;
  if (Object.keys(state.importFiles).length > 0) policy.importFiles = state.importFiles;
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
  profiles: PolicyProfiles | undefined;
  setup: ResolvedSetup[];
  items: ResolvedRequirement[];
  rules: ResolvedRule[];
  files: PolicyFile[];
  seenFiles: Set<string>;
  ids: Set<string>;
  evidenceNames: { by: ResolvedVerify; name: string; line: () => string }[];
  importFiles: Record<string, string>;
  unknownKeys: string[];
  unsupportedField?: string;
};

function walk(
  state: WalkState,
  path: string,
  prefix: string,
  stack: readonly string[],
  scope: ImportScope = {},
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
  if (!parsed.ok && parsed.moved) return `\`${safe}\`: ${parsed.message}`;
  if (!parsed.ok) {
    state.unsupportedField = parsed.unsupportedField;
    return `${safe}${parsed.line === undefined ? "" : `:${parsed.line}`}: ${parsed.message}`;
  }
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
  if (prefix.length > 0 && document.profiles !== undefined) {
    return "profiles is only allowed on the entry policy";
  }
  if (prefix.length === 0) state.profiles = document.profiles;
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
    // Why: A trailing slash matches as plain text, so with a wildcard it would match no file and every check in the import would be skipped.
    const dead = [...(entry.paths ?? []), ...(entry.except ?? [])].find((pattern) =>
      /[*?].*\/$/.test(pattern),
    );
    if (dead !== undefined)
      return `import ${childPrefix}: ${dead} has a wildcard and ends in /, so it matches nothing; write ${dead}**`;
    const inner = narrowScope(scope, `import ${childPrefix}`, entry);
    if (typeof inner === "string") return inner;
    const nested = walk(state, entry.path, childPrefix, childStack, {
      ...inner,
      from: entry.paths === undefined ? scope.from : childPrefix,
    });
    if (nested !== undefined) return nested;
    state.importFiles[childPrefix] = repoPath(entry.path) ?? entry.path;
  }
  for (const [index, raw] of (document.items ?? []).entries()) {
    if (!isSlug(raw.id)) return `invalid id ${raw.id}`;
    const id = prefix.length === 0 ? raw.id : `${prefix}/${raw.id}`;
    if (state.ids.has(id)) return `duplicate requirement id ${id}`;
    state.ids.add(id);
    const scoped = narrowScope(scope, `item ${id}`, raw);
    if (typeof scoped === "string") return scoped;
    const inFile = (name: string) => (prefix.length === 0 ? name : `${prefix}/${name}`);
    const add = (item: ResolvedRequirement) => {
      if (raw.after !== undefined) item.after = raw.after.map(inFile);
      if (raw.optional === true) item.optional = true;
      state.items.push(item);
    };
    if (raw.kind === "command") {
      const item: ResolvedCommand = {
        id,
        kind: "command",
        gate: "beforePR",
        exec: raw.exec,
        timeoutSeconds: raw.timeoutSeconds,
      };
      if (scoped.paths !== undefined) item.paths = scoped.paths;
      if (scoped.except !== undefined) item.except = scoped.except;
      if (raw.ci !== undefined) item.ci = raw.ci;
      if (raw.run_in === "ci") {
        if (!raw.ci?.trim()) return `Check ${id} needs a ci job pattern for run_in: ci.`;
        item.run_in = "ci";
      }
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
        const { dir } = scoped;
        const outside = dir && raw.select.package_roots?.find((root) => !insideDir(dir, root));
        if (outside)
          return `${safe}: item ${raw.id}: select.package_roots entry ${outside} is outside dir ${dir}`;
        item.select = raw.select;
      }
      if (scoped.dir !== undefined) item.dir = scoped.dir;
      add(item);
      continue;
    }
    if (raw.kind === "evidence") {
      const item: ResolvedEvidence = {
        id,
        kind: "evidence",
        gate: "beforePR",
        media: raw.media ?? ["image", "video"],
        minimum: raw.minimum ?? 1,
      };
      if (raw.hint !== undefined) item.hint = raw.hint;
      if (scoped.paths !== undefined) item.paths = scoped.paths;
      if (scoped.except !== undefined) item.except = scoped.except;
      if (raw.recheck === true) item.recheck = true;
      add(item);
      continue;
    }
    if (raw.kind === "preview") {
      const item: ResolvedPreview = {
        id,
        kind: "preview",
        gate: "beforePR",
        approval: raw.approval,
      };
      if (raw.hint !== undefined) item.hint = raw.hint;
      if (scoped.paths !== undefined) item.paths = scoped.paths;
      if (scoped.except !== undefined) item.except = scoped.except;
      if (raw.recheck === true) item.recheck = true;
      add(item);
      continue;
    }
    if (raw.kind === "verify") {
      const item: ResolvedVerify = {
        id,
        kind: "verify",
        stageId: raw.stageId,
        config: raw.config,
        gate: "beforePR",
      };
      if (isRecord(raw.config) && typeof raw.config.evidence === "string") {
        const name = inFile(raw.config.evidence);
        item.config = { ...raw.config, evidence: name };
        const line = () => `${safe}:${yamlLine(text, ["items", index, "config", "evidence"])}`;
        state.evidenceNames.push({ by: item, name, line });
      }
      if (raw.approval !== undefined) item.approval = raw.approval;
      if (scoped.paths !== undefined) item.paths = scoped.paths;
      if (scoped.except !== undefined) item.except = scoped.except;
      if (raw.recheck === true) item.recheck = true;
      add(item);
      continue;
    }
    const skill = repoPath(raw.skill);
    if (skill === undefined || !skill.endsWith("/SKILL.md")) {
      return `skill path is not a repository SKILL.md: ${raw.skill}`;
    }
    const skillFile = state.tree.read(skill);
    if (skillFile.status !== "file") return `skill is missing: ${skill}`;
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
    if (raw.issueMatch !== undefined) item.issueMatch = raw.issueMatch;
    if (raw.scope !== undefined) item.scope = raw.scope;
    if (raw.parallel !== undefined) item.parallel = raw.parallel;
    if (raw.minChangedLines !== undefined) item.minChangedLines = raw.minChangedLines;
    if (scoped.paths !== undefined) item.paths = scoped.paths;
    if (scoped.except !== undefined) item.except = scoped.except;
    if (raw.recheck === true) item.recheck = true;
    add(item);
  }
  return undefined;
}

/* Invariant: Checks get their ids first, so a clash names the field of the setup item. */
function resolveSetup(
  state: WalkState,
  entries: readonly RepositorySetupItem[],
): string | undefined {
  for (const [index, entry] of entries.entries()) {
    if (state.ids.has(entry.id))
      return `id ${entry.id} at /setup/${index}/id is already the id of a check`;
    state.ids.add(entry.id);
    const paths = checkPathPatterns(entry.paths ?? []);
    if (!paths.ok) return `${paths.message} at /setup/${index}/paths`;
    const except = checkPathPatterns(entry.except ?? []);
    if (!except.ok) return `${except.message} at /setup/${index}/except`;
    const { id, run, timeoutSeconds } = entry;
    state.setup.push({
      id,
      kind: "setup",
      gate: "beforePR",
      exec: ["sh", "-c", run],
      timeoutSeconds,
      ...(paths.paths.length > 0 ? { paths: paths.paths } : {}),
      ...(except.paths.length > 0 ? { except: except.paths } : {}),
    });
  }
  return undefined;
}

type ImportScope = { from?: string; paths?: string[]; except?: string[]; dir?: string };

/* Invariant: What an import or item declares only ever narrows the scope around it. */
function narrowScope(
  outer: ImportScope,
  owner: string,
  declared: { paths?: string[]; except?: string[]; dir?: string },
): ImportScope | string {
  const paths = checkPathPatterns(declared.paths ?? []);
  const except = checkPathPatterns(declared.except ?? []);
  if (!except.ok) return except.message;
  if (!paths.ok) return paths.message;
  const { paths: allowed } = outer;
  const outside =
    allowed &&
    paths.paths.find((inner) => !allowed.some((pattern) => patternCovers(pattern, inner)));
  if (outside !== undefined)
    return `${owner}: path ${outside} is outside the paths of import ${outer.from}: ${allowed?.join(", ")}`;
  const scope: ImportScope = {};
  const narrowed = paths.paths.length > 0 ? paths.paths : allowed;
  if (narrowed !== undefined) scope.paths = narrowed;
  const excluded = [...(outer.except ?? []), ...except.paths];
  if (excluded.length > 0) scope.except = excluded;
  const dir = [outer.dir, declared.dir].filter((part) => part !== undefined).join("/");
  if (dir !== "") scope.dir = dir;
  return scope;
}

/* Invariant: A check can only read files that were collected before it, so what `config.evidence` names is listed under `after`. */
function checkEvidenceNames(state: WalkState): string | undefined {
  for (const { by, name, line } of state.evidenceNames) {
    const wrong = `${line()}: item ${by.id}: config.evidence names ${name}, which`;
    const item = state.items.find((entry) => entry.id === name);
    if (item === undefined) return `${wrong} is not a check`;
    if (item.kind !== "evidence" || "supported" in item)
      return `${wrong} is a ${item.kind} check, not evidence`;
    if (!by.after?.includes(name))
      return `${wrong} doesn't run before it; list ${name} under after`;
    item.thisCommit = true;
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
  const early = earlyCommands(state.items);
  const fast = state.items.filter((item) => early.has(item.id) && item.optional !== true);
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
