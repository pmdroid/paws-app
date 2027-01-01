type SchemaField = {
  $ref?: string;
  type?: string;
  const?: unknown;
  enum?: readonly unknown[];
};

type SchemaObject = {
  required?: readonly string[];
  properties: Readonly<Record<string, SchemaField>>;
};

export type PolicySchemaDocument = SchemaObject & {
  properties: { imports: { items: SchemaObject } };
  $defs: Readonly<Record<string, unknown>> & {
    item: { oneOf: readonly { $ref: string }[] };
  };
};

const SETUP_SUMMARY =
  '- setup is not part of this file. In .agents/paws.yaml, setup[]: requires id, run (one shell line); optional timeout="10m" (at most 60m), paths, except';

export const POLICY_SCHEMA_SUMMARY = `Closeout policy schema (.agents/closeout.yaml). No other keys or kinds exist.
- top level: requires specVersion="0.1"; optional description, retry, imports, items, rerun, review_first, profiles
- imports[]: requires path, as; optional paths, except, dir
- items[] kind "command": requires id, gate="beforePR", exec, timeoutSeconds; optional after, optional=true, except, paths, run_in="ci", ci, recheck, since, select, dir, parallel, fast, resources
- items[] kind "review": requires id, gate="beforePR", skill, independence, failOn=P0|P1|P2|P3; optional issueMatch=inform|block|off, scope=candidate|diff, parallel, minChangedLines, after, optional=true, except, paths, recheck
- items[] kind "evidence": requires id, gate="beforePR"; optional media, minimum, hint, approval="human", after, optional=true, except, paths, recheck
- items[] kind "preview": requires id, gate="beforePR", approval="human"; optional hint, after, optional=true, except, paths, recheck
- items[] kind <registered verify stage name>: requires id, gate="beforePR", config; optional approval="always", after, optional=true, except, paths, recheck
${SETUP_SUMMARY}`;

export function summarizePolicySchema(schema: PolicySchemaDocument): string {
  const kinds = schema.$defs.item.oneOf.map((entry) => {
    const name = entry.$ref.slice(entry.$ref.lastIndexOf("/") + 1);
    const kind = name === "verify" ? "<registered verify stage name>" : JSON.stringify(name);
    return `- items[] kind ${kind}: ${fields(schema.$defs[name] as SchemaObject, "kind")}`;
  });
  return [
    "Closeout policy schema (.agents/closeout.yaml). No other keys or kinds exist.",
    `- top level: ${fields(schema)}`,
    `- imports[]: ${fields(schema.properties.imports.items)}`,
    ...kinds,
    SETUP_SUMMARY,
  ].join("\n");
}

export function schemaSummaryDrift(
  schema: PolicySchemaDocument,
  summary = POLICY_SCHEMA_SUMMARY,
): string | undefined {
  const generated = summarizePolicySchema(schema);
  return generated === summary
    ? undefined
    : `policy.schema.json changed; set POLICY_SCHEMA_SUMMARY to:\n${generated}`;
}

function fields(object: SchemaObject, skip?: string): string {
  const required = object.required ?? [];
  const names = Object.keys(object.properties).filter((name) => name !== skip);
  const shown = names.filter((name) => required.includes(name)).map((name) => field(object, name));
  const optional = names.filter((name) => !required.includes(name));
  return `requires ${shown.join(", ")}${optional.length > 0 ? `; optional ${optional.map((name) => field(object, name)).join(", ")}` : ""}`;
}

function field(object: SchemaObject, name: string): string {
  const value = object.properties[name];
  if (value?.const !== undefined) return `${name}=${JSON.stringify(value.const)}`;
  if (value?.enum !== undefined) return `${name}=${value.enum.join("|")}`;
  return name;
}
