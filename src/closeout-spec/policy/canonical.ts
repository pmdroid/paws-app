import { createHash } from "node:crypto";
import {
  SPEC_VERSION,
  type PolicyFile,
  type PolicyProfiles,
  type ResolvedRequirement,
  type ResolvedRule,
  type ResolvedSetup,
  type RerunPolicy,
  type RetryPolicy,
  type ReviewFirstPolicy,
} from "../types";

export function canonicalJson(value: unknown): string {
  return canonicalize(value);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function policyCanonicalJson(policy: {
  files: readonly PolicyFile[];
  items: readonly ResolvedRequirement[];
  setup: readonly ResolvedSetup[];
  rules?: readonly ResolvedRule[];
  retry?: RetryPolicy;
  rerun?: RerunPolicy;
  review_first?: ReviewFirstPolicy;
  profiles?: PolicyProfiles;
}): string {
  const body: Record<string, unknown> = {
    specVersion: SPEC_VERSION,
    files: policy.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
    items: policy.items.map(requirementJson),
  };
  if (policy.retry !== undefined) {
    body.retry = {
      maxFailedAttemptsPerItem: policy.retry.maxFailedAttemptsPerItem,
      scope: policy.retry.scope,
      ...(policy.retry.fix_rounds_per_item !== undefined
        ? { fix_rounds_per_item: policy.retry.fix_rounds_per_item }
        : {}),
      ...(policy.retry.narrow_after_lines !== undefined
        ? { narrow_after_lines: policy.retry.narrow_after_lines }
        : {}),
      ...(policy.retry.maxFailedReviewAttempts !== undefined
        ? { maxFailedReviewAttempts: policy.retry.maxFailedReviewAttempts }
        : {}),
    };
  }
  if (policy.rerun !== undefined) body.rerun = policy.rerun;
  if (policy.review_first !== undefined) body.review_first = policy.review_first;
  if (policy.profiles !== undefined) body.profiles = policy.profiles;
  if (policy.setup.length > 0) body.setup = policy.setup.map(setupJson);
  if (policy.rules !== undefined && policy.rules.length > 0)
    body.rules = policy.rules.map(ruleJson);
  return canonicalJson(body);
}

export function recheckDigest(policy: {
  files: readonly PolicyFile[];
  items: readonly ResolvedRequirement[];
  rules?: readonly ResolvedRule[];
  profiles?: PolicyProfiles;
}): string {
  const items = policy.items.filter((item) => "recheck" in item && item.recheck === true);
  const rules = (policy.rules ?? []).filter((rule) => rule.recheck === true);
  if (items.length === 0 && rules.length === 0) return "";
  const ids = new Set(items.map((item) => item.id));
  const profiles = Object.entries(policy.profiles ?? {}).flatMap(([name, profile]) => {
    const skip = (profile.skip ?? []).filter((id) => ids.has(id));
    const add = (profile.add ?? []).filter((id) => ids.has(id));
    return skip.length + add.length > 0 ? [[name, { skip, add }] as const] : [];
  });
  const body = {
    ...(profiles.length > 0 ? { profiles: Object.fromEntries(profiles) } : {}),
    items: items.map((item) => {
      const json = requirementJson(item);
      delete json.fast;
      delete json.after;
      if (item.kind !== "review" || "supported" in item) return json;
      const dir = item.skill.slice(0, item.skill.lastIndexOf("/") + 1);
      return {
        ...json,
        skillFiles: sortPolicyFiles(policy.files.filter((file) => file.path.startsWith(dir))).map(
          (file) => ({ path: file.path, sha256: file.sha256 }),
        ),
      };
    }),
    rules: rules.map(ruleJson),
  };
  return `sha256:${sha256Text(canonicalJson(body))}`;
}

function ruleJson(rule: ResolvedRule): Record<string, unknown> {
  return withPaths(
    {
      id: rule.id,
      probe: rule.probe,
      probeSha256: rule.probeSha256,
      exec: rule.exec,
      summary: rule.summary,
      failOn: rule.failOn,
      onFail: rule.onFail,
      ...(rule.recheck === true ? { recheck: true } : {}),
    },
    rule.paths,
    rule.except,
  );
}

export function sortPolicyFiles(files: readonly PolicyFile[]): PolicyFile[] {
  const byPath = new Map<string, PolicyFile>();
  for (const file of files) byPath.set(file.path, file);
  return [...byPath.values()].sort((left, right) => compareUtf16(left.path, right.path));
}

function compareUtf16(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function requirementJson(item: ResolvedRequirement): Record<string, unknown> {
  // Why: A profile changes an item for one change only, so the digest reads it as the file has it.
  const filed = item.added === undefined ? item : { ...item, ...item.added };
  const json = kindJson(filed);
  if (filed.after !== undefined) json.after = filed.after;
  if (filed.optional === true) json.optional = true;
  return json;
}

function kindJson(item: ResolvedRequirement): Record<string, unknown> {
  if ("supported" in item) {
    return withPaths(
      { id: item.id, kind: item.kind, gate: item.gate, supported: false },
      item.paths,
      item.except,
    );
  }
  if (item.kind === "command") {
    return withPaths(
      {
        id: item.id,
        kind: item.kind,
        gate: item.gate,
        exec: item.exec,
        timeoutSeconds: item.timeoutSeconds,
        ...(item.run_in ? { run_in: item.run_in } : {}),
        ...(item.ci !== undefined ? { ci: item.ci } : {}),
        ...(item.recheck === true ? { recheck: true } : {}),
        ...(item.since !== undefined ? { since: item.since } : {}),
        ...(item.select !== undefined ? { select: item.select } : {}),
        ...(item.dir !== undefined ? { dir: item.dir } : {}),
        ...(item.parallel === true ? { parallel: true } : {}),
        ...(item.fast === true ? { fast: true } : {}),
      },
      item.paths,
      item.except,
    );
  }
  if (item.kind === "evidence") {
    return withPaths(
      {
        id: item.id,
        kind: item.kind,
        gate: item.gate,
        media: item.media,
        minimum: item.minimum,
        ...(item.hint !== undefined ? { hint: item.hint } : {}),
        ...(item.approval !== undefined ? { approval: item.approval } : {}),
        ...(item.recheck === true ? { recheck: true } : {}),
      },
      item.paths,
      item.except,
    );
  }
  if (item.kind === "verify") {
    return withPaths(
      {
        id: item.id,
        kind: item.stageId,
        gate: item.gate,
        config: item.config,
        ...(item.approval !== undefined ? { approval: item.approval } : {}),
        ...(item.recheck === true ? { recheck: true } : {}),
      },
      item.paths,
      item.except,
    );
  }
  if (item.kind === "preview") {
    return withPaths(
      {
        id: item.id,
        kind: item.kind,
        gate: item.gate,
        approval: item.approval,
        ...(item.hint !== undefined ? { hint: item.hint } : {}),
        ...(item.recheck === true ? { recheck: true } : {}),
      },
      item.paths,
      item.except,
    );
  }
  return withPaths(
    {
      id: item.id,
      kind: item.kind,
      gate: item.gate,
      skill: item.skill,
      independence: {
        differentSession: item.independence.differentSession,
        differentModel: item.independence.differentModel,
      },
      failOn: item.failOn,
      ...(item.issueMatch !== undefined ? { issueMatch: item.issueMatch } : {}),
      ...(item.scope !== undefined ? { scope: item.scope } : {}),
      ...(item.parallel !== undefined ? { parallel: item.parallel } : {}),
      ...(item.minChangedLines !== undefined ? { minChangedLines: item.minChangedLines } : {}),
      ...(item.recheck === true ? { recheck: true } : {}),
    },
    item.paths,
    item.except,
  );
}

function setupJson(step: ResolvedSetup): Record<string, unknown> {
  return withPaths(
    {
      id: step.id,
      kind: step.kind,
      gate: step.gate,
      exec: step.exec,
      timeoutSeconds: step.timeoutSeconds,
    },
    step.paths,
    step.except,
  );
}

function withPaths(
  value: Record<string, unknown>,
  paths: string[] | undefined,
  except: string[] | undefined,
): Record<string, unknown> {
  if (paths !== undefined && paths.length > 0) value.paths = paths;
  if (except !== undefined && except.length > 0) value.except = except;
  return value;
}

function canonicalize(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return canonicalString(value);
  if (typeof value === "number") return canonicalNumber(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((left, right) => compareUtf16(left, right));
    const parts = keys.map((key) => `${canonicalString(key)}:${canonicalize(record[key])}`);
    return `{${parts.join(",")}}`;
  }
  throw new Error("canonical JSON only accepts safe integers");
}

function canonicalNumber(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new Error("canonical JSON only accepts safe integers");
  }
  return Object.is(value, -0) ? "0" : String(value);
}

function canonicalString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case "\\":
        out += "\\\\";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      default: {
        const code = ch.codePointAt(0) ?? 0;
        if (code < 0x20) out += `\\u${code.toString(16).padStart(4, "0")}`;
        else out += ch;
      }
    }
  }
  out += '"';
  return out;
}
