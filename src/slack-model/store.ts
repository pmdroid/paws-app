import { openSecret, sealSecret } from "../credentials";
import {
  auditWorkspaceAccessSteps,
  changeSlackModelSettingSteps,
  deleteSlackModelKeySteps,
  insertSlackModelSettingSteps,
  putSlackModelKeySteps,
  slackModelKeySteps,
  slackModelSettingSteps,
  type Db,
  type Q,
  type SlackModelSettingChange,
  type SlackModelSettingRow,
  type Steps,
} from "../db";
import {
  CHECK_FAILURES,
  MODEL_PROVIDERS,
  PROVIDER_SPECS,
  checkModelId,
  checkPolicy,
  keyProvider,
  runConnectionCheck,
  type CheckFailure,
  type ModelFetch,
  type ModelProvider,
  type ProviderSpec,
} from "./providers";

export type SlackAgentKind = "runner" | "api";

export type SlackModelLimits = {
  timeoutMs: number;
  maxSteps: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  requestsPerHour: number;
  tokensPerDay: number;
};

export type SlackModelDraft = Partial<
  SlackModelLimits & {
    provider: ModelProvider | null;
    model: string | null;
    privacyAcknowledged: boolean;
    zeroDataRetention: boolean;
  }
>;

export type SlackModelView = {
  revision: number;
  agent: SlackAgentKind;
  effectiveAgent: SlackAgentKind;
  provider: ModelProvider | null;
  model: string | null;
  endpoint: string | null;
  limits: SlackModelLimits;
  privacy: { acknowledged: boolean; zeroDataRetention: boolean; terms: string | null };
  key: { saved: boolean; revision: number | null; savedAt: number | null };
  check: {
    state: "never" | "passed" | "failed" | "outdated";
    at: number | null;
    failure: CheckFailure | null;
    message: string | null;
  };
  canActivate: boolean;
  providers: ProviderSpec[];
};

export type SlackModelCheckResult = {
  ok: boolean;
  failure: CheckFailure | null;
  message: string | null;
  view: SlackModelView;
};

export type SlackModelRoute =
  | { agent: "runner" }
  | {
      agent: "api";
      provider: ModelProvider;
      model: string;
      endpoint: string;
      limits: SlackModelLimits;
      zeroDataRetention: boolean;
      revision: number;
      keyRevision: number;
    };

export class SlackModelError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "SlackModelError";
  }
}

export type SlackModelSettings = {
  read(workspaceId: string): Promise<SlackModelView>;
  save(
    workspaceId: string,
    expectedRevision: number,
    draft: SlackModelDraft,
    actorId: string | null,
  ): Promise<SlackModelView>;
  replaceKey(
    workspaceId: string,
    expectedRevision: number,
    key: string,
    actorId: string | null,
  ): Promise<SlackModelView>;
  clearKey(
    workspaceId: string,
    expectedRevision: number,
    actorId: string | null,
  ): Promise<SlackModelView>;
  check(workspaceId: string, actorId: string | null): Promise<SlackModelCheckResult>;
  activate(
    workspaceId: string,
    expectedRevision: number,
    agent: SlackAgentKind,
    actorId: string | null,
  ): Promise<SlackModelView>;
  route(workspaceId: string): Promise<SlackModelRoute>;
};

export type SlackModelSettingsOptions = {
  db: Db;
  secretsDir: string;
  enabled: () => Promise<boolean>;
  fetch?: ModelFetch;
  now?: () => number;
};

export const DEFAULT_LIMITS: SlackModelLimits = {
  timeoutMs: 30_000,
  maxSteps: 6,
  maxInputTokens: 32_000,
  maxOutputTokens: 2_048,
  requestsPerHour: 60,
  tokensPerDay: 500_000,
};

const BOUNDS: Record<keyof SlackModelLimits, [number, number]> = {
  timeoutMs: [1_000, 120_000],
  maxSteps: [1, 20],
  maxInputTokens: [1_000, 200_000],
  maxOutputTokens: [64, 32_000],
  requestsPerHour: [1, 10_000],
  tokensPerDay: [1_000, 100_000_000],
};

const DISABLED = "Slack agent and connections are turned off in Experimental settings.";
const CHANGED = "The Slack model settings changed. Reload and try again.";
const UNSAVED = "Save the Slack model settings first.";

export const sealName = (workspaceId: string, provider: string, revision: number) =>
  `slack-model-key:${workspaceId}:${provider}:${revision}`;

const limitsOf = (row: SlackModelSettingRow): SlackModelLimits => ({
  timeoutMs: row.timeoutMs,
  maxSteps: row.maxSteps,
  maxInputTokens: row.maxInputTokens,
  maxOutputTokens: row.maxOutputTokens,
  requestsPerHour: row.requestsPerHour,
  tokensPerDay: row.tokensPerDay,
});

function verified(row: SlackModelSettingRow): boolean {
  const provider = row.provider as ModelProvider | null;
  return (
    provider !== null &&
    row.model !== null &&
    row.privacyAcknowledged &&
    row.keyRevision > 0 &&
    row.checkFailure === null &&
    row.checkedRevision === row.revision &&
    row.checkedProvider === provider &&
    row.checkedModel === row.model &&
    row.checkedKeyRevision === row.keyRevision &&
    row.checkedPolicy === checkPolicy(provider, row.zeroDataRetention)
  );
}

function checkState(row: SlackModelSettingRow): SlackModelView["check"]["state"] {
  if (row.checkedAt === null) return "never";
  if (row.checkFailure !== null) return "failed";
  return verified(row) ? "passed" : "outdated";
}

function parseDraft(row: SlackModelSettingRow | null, draft: SlackModelDraft): SlackModelDraft {
  const provider = (
    draft.provider === undefined ? (row?.provider ?? null) : draft.provider
  ) as ModelProvider | null;
  if (provider !== null && !MODEL_PROVIDERS.includes(provider))
    throw new SlackModelError("Choose Anthropic, OpenAI or OpenRouter.");
  const parsed: SlackModelDraft = {};
  for (const name of Object.keys(BOUNDS) as (keyof SlackModelLimits)[]) {
    const value = draft[name];
    if (value === undefined) continue;
    const [low, high] = BOUNDS[name];
    if (!Number.isSafeInteger(value) || value < low || value > high)
      throw new SlackModelError(`${name} must be a whole number from ${low} to ${high}.`);
    parsed[name] = value;
  }
  if (draft.model !== undefined && draft.model !== null) {
    const model = draft.model.trim();
    if (provider === null) throw new SlackModelError("Choose a provider before the model.");
    const refusal = checkModelId(provider, model);
    if (refusal !== null) throw new SlackModelError(refusal);
    parsed.model = model;
  } else if (draft.model === null) parsed.model = null;
  if (draft.provider !== undefined) parsed.provider = draft.provider;
  if (draft.privacyAcknowledged !== undefined)
    parsed.privacyAcknowledged = draft.privacyAcknowledged;
  if (draft.zeroDataRetention !== undefined) parsed.zeroDataRetention = draft.zeroDataRetention;
  return parsed;
}

function checkKey(provider: ModelProvider, value: string): string {
  const key = value.trim();
  if (!/^[\x21-\x7e]{8,512}$/.test(key))
    throw new SlackModelError("Enter the API key exactly as the provider shows it.");
  const owner = keyProvider(key);
  if (owner !== null && owner !== provider)
    throw new SlackModelError(
      `This looks like an ${PROVIDER_SPECS[owner].label} key, not a ${PROVIDER_SPECS[provider].label} key.`,
    );
  return key;
}

export function openSlackModelSettings(options: SlackModelSettingsOptions): SlackModelSettings {
  const { db, secretsDir } = options;
  const now = options.now ?? Date.now;
  const fetch = options.fetch ?? ((url: string, init: RequestInit) => globalThis.fetch(url, init));

  const gate = async () => {
    if (!(await options.enabled())) throw new SlackModelError(DISABLED, 404);
  };
  const checking = new Set<string>();

  function* audit(
    q: Q,
    workspaceId: string,
    actorId: string | null,
    action: string,
    subject: string,
    at: number,
  ): Steps<void> {
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId,
      userId: actorId,
      action: `slack_model.${action}`,
      subject,
      now: at,
    });
  }

  function* viewSteps(q: Q, workspaceId: string): Steps<SlackModelView> {
    const row = yield* slackModelSettingSteps(q, workspaceId);
    const key = row === null ? null : yield* slackModelKeySteps(q, workspaceId);
    const provider = (row?.provider ?? null) as ModelProvider | null;
    const spec = provider === null ? null : PROVIDER_SPECS[provider];
    const failure = (row?.checkFailure ?? null) as CheckFailure | null;
    const passed = row !== null && verified(row);
    return {
      revision: row?.revision ?? 0,
      agent: (row?.agent ?? "runner") as SlackAgentKind,
      effectiveAgent: row?.agent === "api" && passed ? "api" : "runner",
      provider,
      model: row?.model ?? null,
      endpoint: spec?.endpoint ?? null,
      limits: row === null ? DEFAULT_LIMITS : limitsOf(row),
      privacy: {
        acknowledged: row?.privacyAcknowledged ?? false,
        zeroDataRetention: row?.zeroDataRetention ?? false,
        terms: spec?.privacy ?? null,
      },
      key: {
        saved: key !== null,
        revision: key?.revision ?? null,
        savedAt: key?.updatedAt ?? null,
      },
      check: {
        state: row === null ? "never" : checkState(row),
        at: row?.checkedAt ?? null,
        failure,
        message: failure === null ? null : CHECK_FAILURES[failure],
      },
      canActivate: passed,
      providers: MODEL_PROVIDERS.map((id) => PROVIDER_SPECS[id]),
    };
  }

  function* existing(q: Q, workspaceId: string, expected: number): Steps<SlackModelSettingRow> {
    const row = yield* slackModelSettingSteps(q, workspaceId);
    if (row === null) throw new SlackModelError(UNSAVED, 409);
    if (row.revision !== expected) throw new SlackModelError(CHANGED, 409);
    return row;
  }

  function* changeSteps(
    q: Q,
    workspaceId: string,
    expected: number,
    change: SlackModelSettingChange,
    at: number,
    bump = true,
  ): Steps<number> {
    const revision = yield* changeSlackModelSettingSteps(
      q,
      workspaceId,
      expected,
      change,
      at,
      bump,
    );
    if (revision === null) throw new SlackModelError(CHANGED, 409);
    return revision;
  }

  async function runCheck(
    workspaceId: string,
    actorId: string | null,
  ): Promise<SlackModelCheckResult> {
    const loaded = await db.run(function* (q) {
      const row = yield* slackModelSettingSteps(q, workspaceId);
      if (row === null) throw new SlackModelError(UNSAVED, 409);
      const key = yield* slackModelKeySteps(q, workspaceId);
      return { row, key };
    });
    const { row, key } = loaded;
    const provider = row.provider as ModelProvider | null;
    let failure: CheckFailure | null = null;
    if (provider === null || row.model === null || !row.privacyAcknowledged) failure = "incomplete";
    else if (key === null || key.provider !== provider || key.revision !== row.keyRevision)
      failure = "missing_key";
    else {
      const outcome = await runConnectionCheck(
        {
          provider,
          model: row.model,
          key: openSecret(
            secretsDir,
            sealName(workspaceId, provider, key.revision),
            key.ciphertext,
          ),
          zeroDataRetention: row.zeroDataRetention,
          timeoutMs: row.timeoutMs,
        },
        fetch,
      );
      failure = outcome.ok ? null : outcome.failure;
    }
    await gate();
    const at = now();
    const view = await db.transaction(function* (q) {
      const passed = failure === null && provider !== null;
      yield* changeSteps(
        q,
        workspaceId,
        row.revision,
        passed
          ? {
              checkedRevision: row.revision,
              checkedProvider: provider,
              checkedModel: row.model,
              checkedKeyRevision: row.keyRevision,
              checkedPolicy: checkPolicy(provider, row.zeroDataRetention),
              checkedAt: at,
              checkFailure: null,
            }
          : {
              checkedRevision: null,
              checkedProvider: null,
              checkedModel: null,
              checkedKeyRevision: null,
              checkedPolicy: null,
              checkedAt: at,
              checkFailure: failure,
              agent: "runner",
            },
        at,
        false,
      );
      yield* audit(
        q,
        workspaceId,
        actorId,
        "check",
        `${passed ? "Passed" : `Failed (${failure})`} the Slack model check for ${provider ?? "no provider"} ${row.model ?? "no model"} key revision ${row.keyRevision} at revision ${row.revision}`,
        at,
      );
      return yield* viewSteps(q, workspaceId);
    });
    return {
      ok: failure === null,
      failure,
      message: failure === null ? null : CHECK_FAILURES[failure],
      view,
    };
  }

  return {
    async read(workspaceId) {
      await gate();
      return db.run((q) => viewSteps(q, workspaceId));
    },

    async save(workspaceId, expectedRevision, draft, actorId) {
      await gate();
      const at = now();
      return db.transaction(function* (q) {
        const stored = yield* slackModelSettingSteps(q, workspaceId);
        const parsed = parseDraft(stored, draft);
        if (stored === null) {
          if (expectedRevision !== 0) throw new SlackModelError(CHANGED, 409);
          yield* insertSlackModelSettingSteps(q, { workspaceId, ...DEFAULT_LIMITS, updatedAt: at });
        }
        const row = yield* existing(q, workspaceId, stored === null ? 1 : expectedRevision);
        const nextProvider = parsed.provider === undefined ? row.provider : parsed.provider;
        const providerChanged = nextProvider !== row.provider;
        const change: SlackModelSettingChange = {
          ...parsed,
          ...(providerChanged && parsed.model === undefined ? { model: null } : {}),
          agent: "runner",
        };
        const revision = yield* changeSteps(q, workspaceId, row.revision, change, at);
        if (providerChanged) {
          const key = yield* slackModelKeySteps(q, workspaceId);
          if (key !== null && key.provider !== nextProvider)
            yield* deleteSlackModelKeySteps(q, workspaceId);
        }
        const fields = Object.keys(change)
          .filter((name) => name !== "agent")
          .sort()
          .join(", ");
        yield* audit(
          q,
          workspaceId,
          actorId,
          "save",
          `Saved the Slack model settings (${fields || "no fields"}) at revision ${revision}`,
          at,
        );
        return yield* viewSteps(q, workspaceId);
      });
    },

    async replaceKey(workspaceId, expectedRevision, value, actorId) {
      await gate();
      const at = now();
      return db.transaction(function* (q) {
        const row = yield* existing(q, workspaceId, expectedRevision);
        const provider = row.provider as ModelProvider | null;
        if (provider === null) throw new SlackModelError("Choose a provider before its key.");
        const key = checkKey(provider, value);
        const keyRevision = row.keyRevision + 1;
        const revision = yield* changeSteps(
          q,
          workspaceId,
          expectedRevision,
          { keyRevision, agent: "runner" },
          at,
        );
        yield* putSlackModelKeySteps(q, {
          workspaceId,
          provider,
          revision: keyRevision,
          ciphertext: sealSecret(secretsDir, sealName(workspaceId, provider, keyRevision), key),
          now: at,
        });
        yield* audit(
          q,
          workspaceId,
          actorId,
          "key_replace",
          `Replaced the Slack model ${PROVIDER_SPECS[provider].label} key (key revision ${keyRevision}) at revision ${revision}`,
          at,
        );
        return yield* viewSteps(q, workspaceId);
      });
    },

    async clearKey(workspaceId, expectedRevision, actorId) {
      await gate();
      const at = now();
      return db.transaction(function* (q) {
        yield* existing(q, workspaceId, expectedRevision);
        const key = yield* slackModelKeySteps(q, workspaceId);
        if (key === null) throw new SlackModelError("No Slack model key is saved.", 404);
        const revision = yield* changeSteps(
          q,
          workspaceId,
          expectedRevision,
          { agent: "runner" },
          at,
        );
        yield* deleteSlackModelKeySteps(q, workspaceId);
        yield* audit(
          q,
          workspaceId,
          actorId,
          "key_clear",
          `Cleared the Slack model key at revision ${revision}`,
          at,
        );
        return yield* viewSteps(q, workspaceId);
      });
    },

    async check(workspaceId, actorId) {
      await gate();
      if (checking.has(workspaceId))
        throw new SlackModelError(
          "A connection check is already running. Wait for it to finish.",
          409,
        );
      checking.add(workspaceId);
      try {
        return await runCheck(workspaceId, actorId);
      } finally {
        checking.delete(workspaceId);
      }
    },
    async activate(workspaceId, expectedRevision, agent, actorId) {
      await gate();
      if (agent !== "runner" && agent !== "api")
        throw new SlackModelError("Choose the runner or the API agent.");
      const at = now();
      return db.transaction(function* (q) {
        const row = yield* existing(q, workspaceId, expectedRevision);
        if (agent === "api" && !verified(row))
          throw new SlackModelError(
            "Run a passing connection check on the current settings before activating.",
            409,
          );
        if (row.agent !== agent) {
          yield* changeSteps(q, workspaceId, expectedRevision, { agent }, at, false);
          yield* audit(
            q,
            workspaceId,
            actorId,
            "activate",
            `Switched Slack chat to the ${agent === "api" ? `API agent (${row.provider} ${row.model})` : "runner"} at revision ${row.revision}`,
            at,
          );
        }
        return yield* viewSteps(q, workspaceId);
      });
    },

    async route(workspaceId) {
      if (!(await options.enabled())) return { agent: "runner" };
      const row = await db.run((q) => slackModelSettingSteps(q, workspaceId));
      if (row === null || row.agent !== "api" || !verified(row)) return { agent: "runner" };
      const provider = row.provider as ModelProvider;
      return {
        agent: "api",
        provider,
        model: row.model!,
        endpoint: PROVIDER_SPECS[provider].endpoint,
        limits: limitsOf(row),
        zeroDataRetention: row.zeroDataRetention,
        revision: row.revision,
        keyRevision: row.keyRevision,
      };
    },
  };
}
