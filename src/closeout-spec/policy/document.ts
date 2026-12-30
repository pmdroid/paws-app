import { journalCaught } from "../../journal";
import { REPOSITORY_CONFIG_PATH } from "../../repository-config";
import Ajv2020 from "ajv/dist/2020";
import type { AnySchema, ErrorObject, ValidateFunction } from "ajv/dist/2020";
import { posix } from "node:path";
import { isNode, LineCounter, parse, parseDocument, YAMLParseError } from "yaml";
import { selectExecError } from "../tests/select";
import policySchema from "../schema/policy.schema.json" with { type: "json" };
import type {
  PolicyCommand,
  EvidenceApprovalMode,
  ReviewScope,
  EvidenceMedia,
  PolicyDocument,
  PolicyEvidence,
  PolicyImport,
  PolicyItem,
  PolicyPreview,
  PolicyProfile,
  PolicyProfiles,
  PolicyReview,
  PolicyVerify,
  PolicyRule,
  PolicySetupStep,
  RerunPolicy,
  RetryPolicy,
  ReviewFirstPolicy,
  RetryScope,
  Severity,
  TestSelect,
} from "../types";

const YAML_OPTIONS = { uniqueKeys: true, version: "1.2" } as const;

export type ParsedPolicy =
  | {
      ok: true;
      document: PolicyDocument;
      unknownKeys: string[];
    }
  | { ok: false; message: string; line?: number };

export type PolicyParser = (text: string) => ParsedPolicy;

/* Why: A parser for one edition of `policy.schema.json`. A key the schema does not know is
 * dropped and named in `unknownKeys`, so a policy written for a newer parser still runs here; the
 * keys it knows are validated strictly. Tests pass an older schema to stand in for an older
 * runner.
 */
export function createPolicyParser(schemaDocument: AnySchema): PolicyParser {
  const schema = readSchema(schemaDocument);
  const commandOnly = ["since", "select", "dir"].filter((key) => commandKnows(schema, key));
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addSchema(schema);
  const validators: Validators = {
    policy: compiled(ajv, "urn:closeout:policy:0.1"),
    command: ajv.compile({ $ref: "urn:closeout:policy:0.1#/$defs/command" }),
    review: ajv.compile({ $ref: "urn:closeout:policy:0.1#/$defs/review" }),
    evidence: ajv.compile({ $ref: "urn:closeout:policy:0.1#/$defs/evidence" }),
    preview: ajv.compile({ $ref: "urn:closeout:policy:0.1#/$defs/preview" }),
  };
  return (text) => {
    let value: unknown;
    try {
      value = parse(text, YAML_OPTIONS);
    } catch (error) {
      journalCaught(error, "document.parsePolicy.parse", null);
      if (error instanceof YAMLParseError && error.code === "DUPLICATE_KEY") {
        return { ok: false, message: "duplicated mapping key" };
      }
      return { ok: false, message: "invalid YAML" };
    }
    if (isRecord(value) && "rules" in value)
      return { ok: false, message: "Move 'rules:' to 'probes:' in .agents/paws.yaml." };
    const unknownKeys: string[] = [];
    const known = knownKeys(value, schema, schema, "", unknownKeys);
    const misplaced = unknownKeys.find((key) =>
      commandOnly.some((name) => new RegExp(`^/items/\\d+/${name}$`).test(key)),
    );
    if (misplaced !== undefined) {
      return { ok: false, message: `${misplaced} is only allowed on kind: command items` };
    }
    const schemaError = schemaMessage(validators, known);
    if (schemaError !== undefined) return { ok: false, message: schemaError };
    const asking = evidenceApproval(known);
    if (asking !== undefined)
      return {
        ok: false,
        message: asking.message,
        line: yamlLine(text, ["items", asking.index, "approval"]),
      };
    try {
      return {
        ok: true,
        document: decodeDocument(known),
        unknownKeys,
      };
    } catch (error) {
      journalCaught(error, "document.parsePolicy.decodeDocument", null);
      const message = error instanceof Error ? error.message : "document does not match the schema";
      return { ok: false, message };
    }
  };
}

type Validators = {
  policy: ValidateFunction;
  command: ValidateFunction;
  review: ValidateFunction;
  evidence: ValidateFunction;
  preview: ValidateFunction;
};

export const parsePolicy: PolicyParser = createPolicyParser(policySchema);

function knownKeys(
  value: unknown,
  node: unknown,
  root: Record<string, unknown>,
  path: string,
  unknown: string[],
): unknown {
  const schema = resolveRef(node, root);
  if (!isRecord(schema)) return value;
  if (Array.isArray(value)) {
    if (schema.items === undefined) return value;
    return value.map((entry, index) =>
      knownKeys(entry, schema.items, root, `${path}/${index}`, unknown),
    );
  }
  if (!isRecord(value)) return value;
  if (Array.isArray(schema.oneOf)) {
    const branch = schema.oneOf.find((option) => {
      const resolved = resolveRef(option, root);
      if (!isRecord(resolved) || !isRecord(resolved.properties)) return false;
      const kind = resolved.properties.kind;
      return isRecord(kind) && kind.const === value.kind;
    });
    return branch === undefined ? value : knownKeys(value, branch, root, path, unknown);
  }
  if (!isRecord(schema.properties) || schema.additionalProperties !== false) return value;
  const properties = schema.properties;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!(key in properties)) {
      unknown.push(`${path}/${key}`);
      continue;
    }
    out[key] = knownKeys(entry, properties[key], root, `${path}/${key}`, unknown);
  }
  return out;
}

function commandKnows(schema: Record<string, unknown>, key: string): boolean {
  const defs = schema.$defs;
  if (!isRecord(defs) || !isRecord(defs.command)) return false;
  const properties = defs.command.properties;
  return isRecord(properties) && key in properties;
}

function resolveRef(node: unknown, root: Record<string, unknown>): unknown {
  let current = node;
  for (let depth = 0; depth < 8 && isRecord(current) && typeof current.$ref === "string"; depth++) {
    const ref = current.$ref;
    if (!ref.startsWith("#/")) return current;
    let target: unknown = root;
    for (const part of ref.slice(2).split("/"))
      target = isRecord(target) ? target[part] : undefined;
    current = target;
  }
  return current;
}

export function tryParseYamlValue(text: string): unknown | undefined {
  try {
    return parse(text, YAML_OPTIONS);
  } catch (caughtError1) {
    journalCaught(caughtError1, "document.tryParseYamlValue.parse", null);
    return undefined;
  }
}

/* Why: Only an error needs a line, so the text is read again for one instead of keeping every position. */
export function yamlLine(text: string, path: readonly (string | number)[]): number {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { ...YAML_OPTIONS, lineCounter });
  for (let depth = path.length; depth > 0; depth--) {
    const node = document.getIn(path.slice(0, depth), true);
    if (isNode(node) && node.range) return lineCounter.linePos(node.range[0]).line;
  }
  return 1;
}

function evidenceApproval(value: unknown): { index: number; message: string } | undefined {
  const items: unknown[] = isRecord(value) && Array.isArray(value.items) ? value.items : [];
  const index = items.findIndex(
    (item) => isRecord(item) && item.kind === "evidence" && item.approval !== undefined,
  );
  if (index < 0) return undefined;
  const { id } = items[index] as { id: string };
  return {
    index,
    message: `item ${id}: an evidence check only collects files, so remove approval: human. To have a person approve them, install the Agent pictures plugin and add a check with kind: agent-pictures, after: [${id}] and config: { evidence: ${id} }`,
  };
}

export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (caughtError2) {
    journalCaught(caughtError2, "document.decodeUtf8.decode", null);
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaMessage(validators: Validators, value: unknown): string | undefined {
  const validatePolicy = validators.policy;
  if (validatePolicy(value)) return undefined;
  const errors = validatePolicy.errors ?? [];
  const structural = errors.find((error) => !error.instancePath.startsWith("/items/"));
  if (structural) return formatError(structural);
  return itemSchemaMessage(validators, value) ?? formatError(errors[0]);
}

function itemSchemaMessage(
  {
    command: validateCommand,
    review: validateReview,
    evidence: validateEvidence,
    preview: validatePreview,
  }: Validators,
  value: unknown,
): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined;
  for (let index = 0; index < value.items.length; index += 1) {
    const item = value.items[index];
    if (!isRecord(item)) return `/items/${index} must be object`;
    if (item.kind === "command") {
      if (!validateCommand(item))
        return formatUnder(`/items/${index}`, validateCommand.errors?.[0]);
    } else if (item.kind === "review") {
      if (!validateReview(item)) return formatUnder(`/items/${index}`, validateReview.errors?.[0]);
    } else if (item.kind === "evidence") {
      if (!validateEvidence(item))
        return formatUnder(`/items/${index}`, validateEvidence.errors?.[0]);
    } else if (item.kind === "preview") {
      if (!validatePreview(item))
        return formatUnder(`/items/${index}`, validatePreview.errors?.[0]);
    } else {
      return `/items/${index} must match exactly one schema in oneOf`;
    }
  }
  return undefined;
}

function formatUnder(prefix: string, error: ErrorObject | undefined): string {
  if (!error) return `${prefix} document does not match the schema`;
  const path = `${prefix}${error.instancePath}`;
  return `${path.length === 0 ? "/" : path} ${errorDetail(error)}`;
}

function formatError(error: ErrorObject | undefined): string {
  if (!error) return "document does not match the schema";
  const path = error.instancePath.length === 0 ? "/" : error.instancePath;
  return `${path} ${errorDetail(error)}`;
}

function errorDetail(error: ErrorObject): string {
  if (error.keyword === "additionalProperties") {
    const property = additionalProperty(error);
    if (property !== undefined) {
      return `must NOT have additional properties ('${property}' was unexpected)`;
    }
  }
  if (error.keyword === "unevaluatedProperties") {
    const params = error.params;
    const property = "unevaluatedProperty" in params ? params.unevaluatedProperty : undefined;
    if (typeof property === "string") return `has unknown key '${property}'`;
  }
  return error.message ?? "document does not match the schema";
}

function additionalProperty(error: ErrorObject): string | undefined {
  const params = error.params;
  if (!("additionalProperty" in params)) return undefined;
  const property = params.additionalProperty;
  return typeof property === "string" ? property : undefined;
}

function decodeDocument(value: unknown): PolicyDocument {
  if (!isRecord(value) || value.specVersion !== "0.1") {
    throw new Error("document does not match the schema");
  }
  const document: PolicyDocument = {
    specVersion: "0.1",
    imports: value.imports === undefined ? [] : decodeImports(value.imports),
    items: value.items === undefined ? [] : decodeItems(value.items),
  };
  if (value.description !== undefined) {
    if (typeof value.description !== "string")
      throw new Error("document does not match the schema");
    document.description = value.description;
  }
  if (value.retry !== undefined) document.retry = decodeRetry(value.retry);
  if (value.rerun !== undefined) document.rerun = decodeRerun(value.rerun);
  if (value.review_first !== undefined)
    document.review_first = decodeReviewFirst(value.review_first);
  if (value.profiles !== undefined) document.profiles = decodeProfiles(value.profiles);
  if (value.setup !== undefined) document.setup = decodeSetup(value.setup);
  return document;
}

const probeValidator = new Ajv2020({ strict: true })
  .addSchema(policySchema)
  .compile<PolicyRule>({ $ref: "urn:closeout:policy:0.1#/$defs/rule" });

export function parseProbe(
  value: unknown,
  index: number,
  unknownKeys: string[],
): PolicyRule | string {
  const path = `/probes/${index}`;
  const known = knownKeys(
    value,
    policySchema.$defs.rule,
    policySchema,
    `${REPOSITORY_CONFIG_PATH}:${path}`,
    unknownKeys,
  );
  return probeValidator(known) ? known : formatUnder(path, probeValidator.errors?.[0]);
}

function decodeRetry(value: unknown): RetryPolicy {
  if (!isRecord(value)) throw new Error("document does not match the schema");
  const retry: RetryPolicy = {
    maxFailedAttemptsPerItem: expectInt(
      value.attempts_per_check ?? value.maxFailedAttemptsPerItem ?? 3,
    ),
    scope: expectScope(value.scope ?? "task"),
  };
  if (value.fix_rounds_per_item !== undefined)
    retry.fix_rounds_per_item = expectInt(value.fix_rounds_per_item);
  if (value.narrow_after_lines !== undefined)
    retry.narrow_after_lines = expectInt(value.narrow_after_lines);
  if (value.maxFailedReviewAttempts !== undefined) {
    retry.maxFailedReviewAttempts = expectInt(value.maxFailedReviewAttempts);
    if (retry.maxFailedReviewAttempts < retry.maxFailedAttemptsPerItem) {
      throw new Error("maxFailedReviewAttempts must be at least maxFailedAttemptsPerItem");
    }
  }
  return retry;
}

function decodeRerun(value: unknown): RerunPolicy {
  if (!isRecord(value)) throw new Error("document does not match the schema");
  const rerun: RerunPolicy = {};
  if (value.conflict !== undefined) {
    if (!isRecord(value.conflict)) throw new Error("document does not match the schema");
    const conflict: NonNullable<RerunPolicy["conflict"]> = {
      reviews: value.conflict.reviews === undefined ? true : expectBoolean(value.conflict.reviews),
    };
    if (value.conflict.run !== undefined) conflict.run = expectStrings(value.conflict.run);
    rerun.conflict = conflict;
  }
  if (value.ci !== undefined) {
    if (!isRecord(value.ci)) throw new Error("document does not match the schema");
    const run = value.ci.run ?? "all";
    if (run !== "all" && run !== "failed") throw new Error("document does not match the schema");
    rerun.ci = { run };
  }
  return rerun;
}

function decodeReviewFirst(value: unknown): ReviewFirstPolicy {
  if (!isRecord(value)) throw new Error("document does not match the schema");
  return value.since_reviews === undefined
    ? {}
    : { since_reviews: expectStrings(value.since_reviews) };
}

function decodeProfiles(value: unknown): PolicyProfiles {
  if (!isRecord(value)) throw new Error("document does not match the schema");
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => {
      if (!isRecord(entry)) throw new Error("document does not match the schema");
      const profile: PolicyProfile = {};
      if (entry.skip !== undefined) profile.skip = expectStrings(entry.skip);
      if (entry.add !== undefined) profile.add = expectStrings(entry.add);
      return [name, profile];
    }),
  );
}

function insideRoot(path: string): boolean {
  const normal = posix.normalize(path);
  return !path.startsWith("/") && normal !== ".." && !normal.startsWith("../");
}

function decodeDir(owner: string, dir: string): string {
  if (!insideRoot(dir) || dir === "." || dir.endsWith("/") || posix.normalize(dir) !== dir)
    throw new Error(
      `${owner}: dir ${dir} must be a normalized path inside the repository, such as apps/web`,
    );
  return dir;
}

function decodeSelect(item: PolicyCommand, value: unknown): TestSelect {
  const runners: unknown[] = ["bun", "vitest", "jest", "go", "cargo", "nextest", "pytest"];
  if (!isRecord(value) || !runners.includes(value.runner))
    throw new Error("document does not match the schema");
  if (item.since !== undefined)
    throw new Error(`item ${item.id}: select cannot be used with since`);
  const runner = value.runner as TestSelect["runner"];
  const shape = selectExecError(runner, item.exec);
  if (shape !== undefined) throw new Error(`item ${item.id}: ${shape}`);
  const select: TestSelect = { runner };
  if (value.always !== undefined) select.always = expectStrings(value.always);
  if (value.full_on !== undefined) select.full_on = expectStrings(value.full_on);
  if (value.ci_only !== undefined) {
    if (!["bun", "vitest", "jest", "pytest"].includes(runner))
      throw new Error(
        `item ${item.id}: select.ci_only needs a file-based runner (bun, vitest, jest or pytest)`,
      );
    select.ci_only = expectStrings(value.ci_only);
  }
  if (value.max_selected !== undefined) select.max_selected = expectInt(value.max_selected);
  if (value.over_max !== undefined) {
    if (value.over_max !== "full" && value.over_max !== "direct")
      throw new Error("document does not match the schema");
    if (value.over_max === "direct" && !["bun", "vitest", "jest"].includes(runner))
      throw new Error(
        `item ${item.id}: select.over_max direct needs select.runner bun, vitest or jest`,
      );
    select.over_max = value.over_max;
  }
  if (value.package_roots !== undefined) {
    if (runner !== "pytest")
      throw new Error(`item ${item.id}: select.package_roots needs select.runner pytest`);
    select.package_roots = expectStrings(value.package_roots);
    const outside = select.package_roots.find((root) => !insideRoot(root));
    if (outside !== undefined)
      throw new Error(`item ${item.id}: select.package_roots entry ${outside} is outside the root`);
  }
  return select;
}

function decodeImports(value: unknown): PolicyImport[] {
  if (!Array.isArray(value)) throw new Error("document does not match the schema");
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.as !== "string") {
      throw new Error("document does not match the schema");
    }
    const decoded: PolicyImport = { path: entry.path, as: entry.as };
    if (entry.paths !== undefined) decoded.paths = expectStrings(entry.paths);
    if (entry.except !== undefined) decoded.except = expectStrings(entry.except);
    if (entry.dir !== undefined)
      decoded.dir = decodeDir(`import ${entry.as}`, expectString(entry.dir));
    return decoded;
  });
}

function decodeItems(value: unknown): PolicyItem[] {
  if (!Array.isArray(value)) throw new Error("document does not match the schema");
  return value.map((entry) => {
    const item = decodeItem(entry);
    if (isRecord(entry) && entry.after !== undefined) item.after = expectStrings(entry.after);
    if (isRecord(entry) && entry.optional === true) item.optional = true;
    return item;
  });
}

function decodeItem(value: unknown): PolicyItem {
  if (!isRecord(value) || typeof value.id !== "string" || value.gate !== "beforePR") {
    throw new Error("document does not match the schema");
  }
  const paths = value.paths === undefined ? undefined : expectStrings(value.paths);
  const recheck = value.recheck === undefined ? undefined : expectBoolean(value.recheck);
  if (value.kind === "command") {
    const item: PolicyCommand = {
      id: value.id,
      kind: "command",
      gate: "beforePR",
      exec: expectStrings(value.exec),
      timeoutSeconds: expectInt(value.timeoutSeconds),
    };
    if (paths !== undefined) item.paths = paths;
    if (value.except !== undefined) item.except = expectStrings(value.except);
    if (value.run_in === "ci") item.run_in = "ci";
    if (value.ci !== undefined) item.ci = expectString(value.ci);
    if (recheck !== undefined) item.recheck = recheck;
    if (value.since !== undefined) {
      const since = expectStrings(value.since);
      if (since.filter((entry) => entry === "{since}").length !== 1) {
        throw new Error(`item ${value.id}: since must contain exactly one "{since}" element`);
      }
      item.since = since;
    }
    if (value.select !== undefined) item.select = decodeSelect(item, value.select);
    if (value.dir !== undefined) item.dir = decodeDir(`item ${value.id}`, expectString(value.dir));
    if (value.parallel !== undefined) item.parallel = value.parallel === true;
    if (value.fast !== undefined) item.fast = expectBoolean(value.fast);
    if (isRecord(value.resources))
      item.resources = {
        cpus: Number(value.resources.cpus),
        memory_gb: Number(value.resources.memory_gb),
      };
    return item;
  }
  if (value.kind === "review") {
    const item: PolicyReview = {
      id: value.id,
      kind: "review",
      gate: "beforePR",
      skill: expectString(value.skill),
      independence: decodeIndependence(value.independence),
      failOn: expectSeverity(value.failOn),
    };
    if (value.issueMatch === "inform" || value.issueMatch === "block" || value.issueMatch === "off")
      item.issueMatch = value.issueMatch;
    if (value.scope !== undefined) item.scope = expectReviewScope(value.scope);
    if (value.parallel !== undefined) item.parallel = value.parallel === true;
    if (value.minChangedLines !== undefined)
      item.minChangedLines = expectInt(value.minChangedLines);
    if (paths !== undefined) item.paths = paths;
    if (value.except !== undefined) item.except = expectStrings(value.except);
    if (recheck !== undefined) item.recheck = recheck;
    return item;
  }
  if (value.kind === "evidence") {
    const item: PolicyEvidence = { id: value.id, kind: "evidence", gate: "beforePR" };
    if (value.media !== undefined) item.media = expectStrings(value.media).map(expectMedia);
    if (value.minimum !== undefined) item.minimum = expectInt(value.minimum);
    if (value.hint !== undefined) item.hint = expectString(value.hint);
    if (paths !== undefined) item.paths = paths;
    if (value.except !== undefined) item.except = expectStrings(value.except);
    if (recheck !== undefined) item.recheck = recheck;
    return item;
  }
  if (value.kind === "preview") {
    const item: PolicyPreview = {
      id: value.id,
      kind: "preview",
      gate: "beforePR",
      approval: expectApproval(value.approval),
    };
    if (value.hint !== undefined) item.hint = expectString(value.hint);
    if (paths !== undefined) item.paths = paths;
    if (value.except !== undefined) item.except = expectStrings(value.except);
    if (recheck !== undefined) item.recheck = recheck;
    return item;
  }
  if (!isVerifyConfig(value.config))
    throw new Error(`item ${value.id}: config must be JSON with safe integer numbers`);
  const item: PolicyVerify = {
    id: value.id,
    kind: "verify",
    stageId: expectString(value.kind),
    gate: "beforePR",
    config: value.config,
  };
  if (value.approval === "always") item.approval = value.approval;
  if (paths !== undefined) item.paths = paths;
  if (value.except !== undefined) item.except = expectStrings(value.except);
  if (recheck !== undefined) item.recheck = recheck;
  return item;
}

function isVerifyConfig(
  value: unknown,
  ancestors = new Set<object>(),
): value is PolicyVerify["config"] {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isSafeInteger(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = Object.values(value).every((entry) => isVerifyConfig(entry, ancestors));
  ancestors.delete(value);
  return valid;
}

function expectReviewScope(value: unknown): ReviewScope {
  if (value === "candidate" || value === "diff") return value;
  throw new Error("document does not match the schema");
}

function expectApproval(value: unknown): EvidenceApprovalMode {
  if (value === "human") return value;
  throw new Error("document does not match the schema");
}

function expectMedia(value: string): EvidenceMedia {
  if (value === "image" || value === "video") return value;
  throw new Error("document does not match the schema");
}

function decodeSetup(value: unknown): PolicySetupStep[] {
  if (!Array.isArray(value)) throw new Error("document does not match the schema");
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      throw new Error("document does not match the schema");
    }
    const step: PolicySetupStep = {
      id: entry.id,
      exec: expectStrings(entry.exec),
      timeoutSeconds: expectInt(entry.timeoutSeconds),
    };
    if (entry.paths !== undefined) step.paths = expectStrings(entry.paths);
    if (entry.except !== undefined) step.except = expectStrings(entry.except);
    return step;
  });
}

function decodeIndependence(value: unknown): {
  differentSession: boolean;
  differentModel: boolean;
} {
  if (!isRecord(value)) throw new Error("document does not match the schema");
  if (typeof value.differentSession !== "boolean" || typeof value.differentModel !== "boolean") {
    throw new Error("document does not match the schema");
  }
  return { differentSession: value.differentSession, differentModel: value.differentModel };
}

function expectString(value: unknown): string {
  if (typeof value !== "string") throw new Error("document does not match the schema");
  return value;
}

function expectBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("document does not match the schema");
  return value;
}

function expectStrings(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error("document does not match the schema");
  }
  return value;
}

function expectInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("document does not match the schema");
  }
  return value;
}

function expectScope(value: unknown): RetryScope {
  if (value === "task" || value === "candidate") return value;
  throw new Error("document does not match the schema");
}

function expectSeverity(value: unknown): Severity {
  if (value === "P0" || value === "P1" || value === "P2" || value === "P3") return value;
  throw new Error("document does not match the schema");
}

function readSchema(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("policy schema is not an object");
  return value;
}

function compiled(ajv: Ajv2020, id: string): ValidateFunction {
  const validate = ajv.getSchema(id);
  if (!validate) throw new Error(`policy schema ${id} did not compile`);
  return validate;
}
