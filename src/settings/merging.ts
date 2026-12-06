import { isWorkspaceAdmin } from "../workspace";
import { journalCaught } from "../journal";
import {
  DEFAULT_COMMENT_WAIT,
  DEFAULT_CONFLICT_PRONE_AFTER,
  DEFAULT_CONFLICT_PRONE_DAYS,
  loadSettings,
  MAX_CONFLICT_PRONE_AFTER,
  MAX_CONFLICT_PRONE_DAYS,
  MAX_MERGE_PARALLEL,
  MERGE_NO_PROJECT,
  parseCommentWait,
  parseMergeLanes,
  parseMergePolicy,
  readMergeSettings,
  storedMerge,
  writeMergePolicy,
  type CommentWait,
  type CommentWaitInput,
  type MergeChoice,
  type MergeLaneSplit,
  type MergeNoProject,
  type MergePolicy,
  type MergeSettings,
  type StoredMerge,
} from "../config";
import {
  DEFAULT_SESSION_DONE,
  parseSessionDone,
  readSessionDone,
  saveSessionDone,
  type Db,
  type SessionDoneSettings,
} from "../db";
import { resolveRepositoryMergeSettings, type RepositoryConfigReader } from "../repository-config";
import { json, localRequest, readJson, sameToken } from "./handler";

export type MergeSettingsOptions = {
  trustedOrigin?: string;
  role?: string;
  /** Invalidate cached risk policy inputs after a settings write. */
  changed?: () => void;
  home: string;
  csrfToken: string;
  store?: Db;
  /** Records each change in the audit history. */
  audit?: (action: string, subject: string) => Promise<void>;
  /**
   * The configured repositories (`owner/repo`) whose base branch has a GitHub merge queue. The
   * page offers "Add to the GitHub merge queue" only when one has.
   */
  githubQueues?: (signal: AbortSignal) => Promise<string[]>;
  upToDateRules?: (signal: AbortSignal) => Promise<string[]>;
  /**
   * Whether a high-risk pull request waits for an approval in Paws, and why not. The gate needs
   * a dashboard link a person can open, so a Paws without an https public URL keeps it off.
   */
  riskGate?: { on: boolean; reason?: string };
  /** Repositories Paws can access, `owner/repo`. */
  repos?: string[];
  /** A repository's `.agents/paws.yaml` on main, for the conflict-prone files it never holds. */
  readRepositoryConfig?: RepositoryConfigReader;
  /** The files with at least `conflicts` merge-queue conflicts in the last `days` days, shown read-only. */
  hotFiles?: (rule: { conflicts: number; days: number }) => Promise<HotFileView[]>;
  /** Current overlap holds: `held` waits for `holder` to merge because both change `files`. */
  overlapHolds?: () => Promise<OverlapHoldView[]>;
};

export type OverlapHold = { held: string; holder: string };
export type OverlapHoldView = OverlapHold & { repository: string; files: string[] };

/** One conflict-prone file under Settings › Merging. */
export type HotFileView = {
  repository: string;
  path: string;
  conflicts: number;
  items: string[];
  holds?: OverlapHold[];
  held?: boolean;
};

export const MERGE_SETTINGS_PATH = "/api/settings/merging";

const ORDER_NAMES: Record<MergeChoice["order"], string> = {
  queue: "Merge queue",
  "ci-green": "Merge each pull request when its CI is green",
  "github-queue": "Add to the GitHub merge queue",
};
const MAIN_MOVED_NAMES: Record<MergeChoice["mainMoved"], string> = {
  overlap: "Update and re-test only when main changed the same files or package",
  green: "Merge on green CI without updating the branch onto main",
  ci: "Always update the branch and wait for CI",
  closeout: "Always update the branch and run Closeout again",
};

export async function handleMergeSettingsRequest(
  request: Request,
  options: MergeSettingsOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== MERGE_SETTINGS_PATH) return null;
  if (!localRequest(request, options.trustedOrigin))
    return json({ error: "Merging settings are only available on the local Paws origin" }, 403);
  if (request.method === "GET") {
    let policy: MergeSettings;
    try {
      policy = readMergeSettings(loadSettings(options.home));
    } catch (caughtError1) {
      journalCaught(caughtError1, "merging.handleMergeSettingsRequest.readMergeSettings", null);
      return json({ error: "Merging settings could not be read" }, 503);
    }
    let session: SessionDoneSettings;
    try {
      session = options.store ? await readSessionDone(options.store) : DEFAULT_SESSION_DONE;
    } catch (caughtError2) {
      journalCaught(caughtError2, "merging.handleMergeSettingsRequest.readSessionDone", null);
      return json({ error: "Merging settings could not be read" }, 503);
    }
    return json({
      default: policy.default,
      ...projectSettingsView(policy),
      ...session,
      autoApproveHighRisk: policy.autoApproveHighRisk,
      overlapHold: policy.overlapHold,
      lanes: policy.lanes,
      noProject: policy.noProject,
      parallel: policy.parallel,
      conflictProneAfter: policy.conflictProneAfter,
      conflictProneDays: policy.conflictProneDays,
      commentWait: policy.commentWait,
      ...(options.riskGate ? { riskGate: options.riskGate } : {}),
      ...(options.githubQueues ? await githubQueueView(options.githubQueues) : {}),
      ...(options.upToDateRules ? await upToDateRuleView(options.upToDateRules) : {}),
      ...(options.hotFiles
        ? await hotFileView(
            () =>
              options.hotFiles!({
                conflicts: policy.conflictProneAfter,
                days: policy.conflictProneDays,
              }),
            options.overlapHolds,
            (repositories) => parallelFilesView(repositories, options),
          )
        : {}),
    });
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return json({ error: "Only workspace admins can change merging settings." }, 403);
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return json({ error: "CSRF token missing" }, 403);
  let body: unknown;
  try {
    body = await readJson(request);
  } catch (caughtError3) {
    journalCaught(caughtError3, "merging.handleMergeSettingsRequest.readJson", null);
    return json({ error: "Expected a JSON body of at most 128 KiB" }, 400);
  }
  let policy: MergePolicy;
  // Optional, so a page that does not show the comment wait keeps it.
  let commentWait: CommentWaitInput | undefined;
  let autoApproveHighRisk: boolean | undefined;
  let overlapHold: boolean | undefined;
  let lanes: MergeLaneSplit[] | undefined;
  let noProject: MergeNoProject | undefined;
  let parallel: number | undefined;
  const conflictProne: { conflictProneAfter?: number; conflictProneDays?: number } = {};
  let session: Partial<Record<keyof SessionDoneSettings, unknown>> | undefined;
  try {
    if (isRecord(body) && ("sessionDone" in body || "sessionQuietMinutes" in body)) {
      const { sessionDone, sessionQuietMinutes, ...rest } = body;
      session = { sessionDone, sessionQuietMinutes };
      body = rest;
    }
    if (isRecord(body) && "parallel" in body) {
      const { parallel: count, ...rest } = body;
      if (
        typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > MAX_MERGE_PARALLEL
      )
        throw new Error(`parallel must be a whole number from 1 to ${MAX_MERGE_PARALLEL}`);
      parallel = count;
      body = rest;
    }
    for (const [field, max] of [
      ["conflictProneAfter", MAX_CONFLICT_PRONE_AFTER],
      ["conflictProneDays", MAX_CONFLICT_PRONE_DAYS],
    ] as const)
      if (isRecord(body) && field in body) {
        const { [field]: count, ...rest } = body;
        if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > max)
          return json({ error: `${field} must be a whole number from 1 to ${max}`, field }, 400);
        conflictProne[field] = count;
        body = rest;
      }
    if (isRecord(body) && "lanes" in body) {
      const { lanes: splits, ...rest } = body;
      lanes = parseMergeLanes(splits);
      body = rest;
    }
    if (isRecord(body) && "noProject" in body) {
      const { noProject: choice, ...rest } = body;
      if (!MERGE_NO_PROJECT.includes(choice as MergeNoProject))
        throw new Error(`noProject must be ${MERGE_NO_PROJECT.join(" or ")}`);
      noProject = choice as MergeNoProject;
      body = rest;
    }
    if (isRecord(body) && "commentWait" in body) {
      const { commentWait: wait, ...rest } = body;
      commentWait = parseCommentWait(wait);
      body = rest;
    }
    if (isRecord(body) && "autoApproveHighRisk" in body) {
      const { autoApproveHighRisk: enabled, ...rest } = body;
      if (typeof enabled !== "boolean") throw new Error("autoApproveHighRisk must be a boolean");
      autoApproveHighRisk = enabled;
      body = rest;
    }
    if (isRecord(body) && "overlapHold" in body) {
      const { overlapHold: enabled, ...rest } = body;
      if (typeof enabled !== "boolean") throw new Error("overlapHold must be a boolean");
      overlapHold = enabled;
      body = rest;
    }
    policy = parseMergePolicy(body);
  } catch (error) {
    journalCaught(error, "merging.handleMergeSettingsRequest.parseMergePolicy", null);
    return json(
      { error: error instanceof Error ? error.message : "Invalid merging settings" },
      400,
    );
  }
  // A malformed saved file is repaired by this write.
  let current: StoredMerge = {};
  let before: MergeSettings | null = null;
  try {
    const config = loadSettings(options.home);
    current = storedMerge(config);
    before = readMergeSettings(config);
  } catch (caughtError4) {
    journalCaught(caughtError4, "merging.handleMergeSettingsRequest.loadSettings", null);
  }
  let sessionBefore = DEFAULT_SESSION_DONE;
  let sessionAfter = DEFAULT_SESSION_DONE;
  try {
    if (options.store) sessionBefore = await readSessionDone(options.store);
    sessionAfter = session ? parseSessionDone(session, sessionBefore) : sessionBefore;
  } catch (error) {
    journalCaught(error, "merging.handleMergeSettingsRequest.parseSessionDone", null);
    return json({ error: error instanceof Error ? error.message : "Invalid session setting" }, 400);
  }
  if (session && !options.store) return json({ error: "Merging settings could not be saved" }, 503);
  if (autoApproveHighRisk === true && !before?.autoApproveHighRisk && !options.riskGate?.on)
    return json(
      { error: "Turn on the risk gate before enabling automatic high-risk approval." },
      400,
    );
  if (
    options.githubQueues &&
    policy.default.order === "github-queue" &&
    before?.default.order !== "github-queue"
  ) {
    let repositories: string[] | null = null;
    try {
      repositories = await options.githubQueues(AbortSignal.timeout(10_000));
    } catch (caughtError5) {
      journalCaught(caughtError5, "merging.handleMergeSettingsRequest.githubQueues", null);
    }
    if (repositories !== null && repositories.length === 0)
      return json(
        {
          error:
            "No configured repository has a GitHub merge queue, so Add to the GitHub merge queue is not available.",
        },
        400,
      );
  }
  try {
    await writeMergePolicy(
      options.home,
      policy,
      {
        ...current,
        ...(autoApproveHighRisk === undefined ? {} : { autoApproveHighRisk }),
        ...(overlapHold === undefined ? {} : { overlapHold }),
        ...(lanes === undefined ? {} : { lanes }),
        ...(noProject === undefined ? {} : { noProject }),
        ...(parallel === undefined ? {} : { parallel }),
        ...conflictProne,
      },
      commentWait,
    );
  } catch (caughtError6) {
    journalCaught(caughtError6, "merging.handleMergeSettingsRequest.writeMergePolicy", null);
    return json({ error: "Merging settings could not be saved" }, 503);
  }
  try {
    if (session && options.store) await saveSessionDone(options.store, sessionAfter);
  } catch (caughtError7) {
    journalCaught(caughtError7, "merging.handleMergeSettingsRequest.saveSessionDone", null);
    return json({ error: "Merging settings could not be saved" }, 503);
  }
  if (
    sessionAfter.sessionDone !== sessionBefore.sessionDone ||
    sessionAfter.sessionQuietMinutes !== sessionBefore.sessionQuietMinutes
  )
    await options.audit?.(
      "settings.merging",
      `Linear session finishes: ${sessionBefore.sessionDone}, ${sessionBefore.sessionQuietMinutes} quiet minutes → ${sessionAfter.sessionDone}, ${sessionAfter.sessionQuietMinutes} quiet minutes`,
    );
  try {
    options.changed?.();
  } catch (error) {
    journalCaught(error, "merging.handleMergeSettingsRequest.changed", null);
  }
  for (const change of mergeChanges(before, policy))
    await options.audit?.("settings.merging", change);
  if (lanes !== undefined && lanes.join() !== before?.lanes.join())
    await options.audit?.(
      "settings.merging",
      `Merge lanes split by: ${before?.lanes.join(", ") || "repository"} → ${lanes.join(", ") || "repository"}`,
    );
  if (noProject !== undefined && noProject !== before?.noProject)
    await options.audit?.(
      "settings.merging",
      `Issues without a project merge: ${before?.noProject ?? "own"} → ${noProject}`,
    );
  if (parallel !== undefined && parallel !== (before?.parallel ?? 1))
    await options.audit?.(
      "settings.merging",
      `Merges at once in a lane: ${before?.parallel ?? 1} → ${parallel}`,
    );
  const afterBefore = before?.conflictProneAfter ?? DEFAULT_CONFLICT_PRONE_AFTER;
  if (
    conflictProne.conflictProneAfter !== undefined &&
    conflictProne.conflictProneAfter !== afterBefore
  )
    await options.audit?.(
      "settings.merging",
      `Conflicts that make a file conflict-prone: ${afterBefore} → ${conflictProne.conflictProneAfter}`,
    );
  const daysBefore = before?.conflictProneDays ?? DEFAULT_CONFLICT_PRONE_DAYS;
  if (
    conflictProne.conflictProneDays !== undefined &&
    conflictProne.conflictProneDays !== daysBefore
  )
    await options.audit?.(
      "settings.merging",
      `Days a conflict counts toward conflict-prone: ${daysBefore} → ${conflictProne.conflictProneDays}`,
    );
  if (
    autoApproveHighRisk !== undefined &&
    autoApproveHighRisk !== (before?.autoApproveHighRisk ?? false)
  )
    await options.audit?.(
      "settings.merging",
      `Automatic high-risk approval: ${autoApproveHighRisk ? "on" : "off"}`,
    );
  if (overlapHold !== undefined && overlapHold !== (before?.overlapHold ?? true))
    await options.audit?.(
      "settings.merging",
      `Hold work that changes conflict-prone files: ${overlapHold ? "on" : "off"}`,
    );
  const waitBefore = before?.commentWait ?? DEFAULT_COMMENT_WAIT;
  const waitAfter: CommentWait = { ...waitBefore, ...commentWait };
  if (
    waitAfter.quietSeconds !== waitBefore.quietSeconds ||
    waitAfter.maxWaitSeconds !== waitBefore.maxWaitSeconds
  )
    await options.audit?.(
      "settings.merging",
      `Pull request comment wait: ${waitBefore.quietSeconds}s quiet, ${waitBefore.maxWaitSeconds}s at most → ${waitAfter.quietSeconds}s quiet, ${waitAfter.maxWaitSeconds}s at most`,
    );
  if (waitAfter.reviewWaitMaxSeconds !== waitBefore.reviewWaitMaxSeconds)
    await options.audit?.(
      "settings.merging",
      `Review check wait: ${waitBefore.reviewWaitMaxSeconds}s at most → ${waitAfter.reviewWaitMaxSeconds}s at most`,
    );
  let after: MergeSettings | null = null;
  try {
    after = readMergeSettings(loadSettings(options.home));
  } catch (caughtError) {
    journalCaught(caughtError, "merging.handleMergeSettingsRequest.readSaved", null);
  }
  return json({
    default: policy.default,
    ...projectSettingsView(after),
    ...sessionAfter,
    autoApproveHighRisk: autoApproveHighRisk ?? before?.autoApproveHighRisk ?? false,
    overlapHold: after?.overlapHold ?? overlapHold ?? before?.overlapHold ?? true,
    lanes: after?.lanes ?? lanes,
    noProject: after?.noProject ?? noProject,
    parallel: after?.parallel ?? parallel,
    conflictProneAfter:
      after?.conflictProneAfter ?? conflictProne.conflictProneAfter ?? afterBefore,
    conflictProneDays: after?.conflictProneDays ?? conflictProne.conflictProneDays ?? daysBefore,
    commentWait: waitAfter,
  });
}

/** Each repository's `merge.parallel_files` from its `.agents/paws.yaml` on main. */
async function parallelFilesView(
  repositories: readonly string[],
  options: MergeSettingsOptions,
): Promise<{ repository: string; paths: string[] }[]> {
  const names = new Map<string, string>();
  for (const repository of [...repositories, ...(options.repos ?? [])])
    if (!names.has(repository.toLowerCase())) names.set(repository.toLowerCase(), repository);
  const read = options.readRepositoryConfig;
  if (!read) return [];
  const views = await Promise.all(
    [...names.values()].map(async (repository) => {
      const config = await read(repository).catch((error: unknown) => {
        journalCaught(error, "merging.parallelFilesView.read", null);
        return undefined;
      });
      return { repository, paths: resolveRepositoryMergeSettings(config).parallelFiles };
    }),
  );
  return views.filter((view) => view.paths.length > 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function githubQueueView(
  githubQueues: (signal: AbortSignal) => Promise<string[]>,
): Promise<{ githubQueue: { repositories: string[] } | null; githubQueueError?: string }> {
  try {
    return { githubQueue: { repositories: await githubQueues(AbortSignal.timeout(10_000)) } };
  } catch (caughtError7) {
    journalCaught(caughtError7, "merging.githubQueueView.githubQueues", null);
    return {
      githubQueue: null,
      githubQueueError: "Paws could not check which repositories have a GitHub merge queue.",
    };
  }
}

async function upToDateRuleView(
  upToDateRules: (signal: AbortSignal) => Promise<string[]>,
): Promise<{ upToDateRule?: string[] }> {
  const repositories = await upToDateRules(AbortSignal.timeout(10_000)).catch((caughtError8) => {
    journalCaught(caughtError8, "merging.upToDateRuleView.upToDateRules", null);
    return [];
  });
  return repositories.length ? { upToDateRule: repositories } : {};
}

async function hotFileView(
  read: () => Promise<HotFileView[]>,
  readHolds: (() => Promise<OverlapHoldView[]>) | undefined,
  readParallel: (
    repositories: readonly string[],
  ) => Promise<{ repository: string; paths: string[] }[]>,
): Promise<{ hotFiles?: HotFileView[] }> {
  let files: HotFileView[];
  try {
    files = await read();
  } catch (caughtError) {
    journalCaught(caughtError, "merging.hotFileView.read", null);
    return {};
  }
  const parallel = await readParallel(files.map((file) => file.repository));
  const listed = new Set(files.map((file) => `${file.repository.toLowerCase()}\0${file.path}`));
  for (const entry of parallel)
    for (const path of entry.paths)
      if (!listed.has(`${entry.repository.toLowerCase()}\0${path}`))
        files.push({ repository: entry.repository, path, conflicts: 0, items: [] });
  const holds = await (readHolds?.() ?? Promise.resolve([])).catch((caughtError) => {
    journalCaught(caughtError, "merging.hotFileView.readHolds", null);
    return [];
  });
  return {
    hotFiles: files.map((source) => {
      const file = {
        ...source,
        held: !parallel.some(
          (entry) =>
            entry.repository.toLowerCase() === source.repository.toLowerCase() &&
            entry.paths.includes(source.path),
        ),
      };
      const named = holds
        .filter(
          (hold) =>
            hold.repository.toLowerCase() === file.repository.toLowerCase() &&
            hold.files.includes(file.path),
        )
        .map(({ held, holder }) => ({ held, holder }));
      return named.length ? { ...file, holds: named } : file;
    }),
  };
}

/** One line per changed choice, for the audit history. */
export function mergeChanges(
  before: Pick<MergePolicy, "default"> | null,
  after: Pick<MergePolicy, "default">,
): string[] {
  const changes: string[] = [];
  for (const [key, names, title] of [
    ["order", ORDER_NAMES, "merge order"],
    ["mainMoved", MAIN_MOVED_NAMES, "when main moved"],
  ] as const) {
    const old = before?.default[key];
    const next = after.default[key];
    if (old === next) continue;
    const name = (value: string | undefined) =>
      value === undefined ? "inherited" : (names as Record<string, string>)[value]!;
    changes.push(`Workspace default ${title}: ${name(old)} → ${name(next)}`);
  }
  return changes;
}

function projectSettingsView(settings: MergeSettings | null) {
  return {
    projects: Object.fromEntries(
      Object.entries(settings?.projectLanes ?? {}).map(([id, lane]) => [id, { lane }]),
    ),
  };
}
