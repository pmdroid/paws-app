import { z } from "zod";
import { WORK_LIVES, WORK_REASONS, WORK_STEPS } from "../core";
import { journalCaught } from "../journal";
import { readBoundedJson } from "../webhook-body";

export type RouteContract = Readonly<{
  method: string;
  path: string;
  summary: string;
  request?: z.ZodType;
  responses: Readonly<Record<number, z.ZodType>>;
}>;

export function route<const T extends RouteContract>(contract: T): Readonly<T> {
  Object.freeze(contract.responses);
  return Object.freeze(contract);
}

export const errorBody = z.object({ error: z.string() });

/* Invariant: What `saidOf` says about work. */
export const workSaid = z.object({
  state: z.enum(WORK_LIVES),
  reason: z.enum(WORK_REASONS).nullable(),
  step: z.enum(WORK_STEPS).nullable(),
});

export class ContractBodyError extends Error {
  constructor(
    readonly issues: z.core.$ZodIssue[],
    cause?: SyntaxError,
  ) {
    super(cause?.message ?? "Invalid request body.", { cause });
    this.name = "ContractBodyError";
  }
}

export async function readBody<S extends z.ZodType>(
  contract: RouteContract & { request: S },
  request: Request,
  limit: number,
): Promise<z.output<S>> {
  const body = await readBoundedJson(request, limit).catch((error) => {
    if (error instanceof SyntaxError) throw new ContractBodyError([], error);
    throw error;
  });
  const result = contract.request.safeParse(body);
  if (!result.success) throw new ContractBodyError(result.error.issues);
  return result.data;
}

export class ContractResponseError extends Error {}

export function send(contract: RouteContract, status: number, body: unknown): Response {
  const parsed = contract.responses[status]?.safeParse(body);
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (parsed?.success) return Response.json(parsed.data, { status, headers });

  const paths = parsed?.error.issues.map(({ path }) => path.join(".") || "$") ?? ["$status"];
  const message = `http_contract_mismatch route=${contract.method} ${contract.path} issues=${paths.join(",")}`;
  if (process.env.NODE_ENV === "test") throw new ContractResponseError(message);
  journalCaught(new Error(message), "send", null);
  const error = "Paws built a response that doesn't match its contract.";
  return Response.json({ error }, { status: 500, headers });
}

function content(schema: z.ZodType, io: "input" | "output") {
  return { "application/json": { schema: z.toJSONSchema(schema, { io }) } };
}

function operation(contract: RouteContract) {
  const names = Array.from(contract.path.matchAll(/\/:([^/]+)/g), (m) => m[1]!);
  const schema = { type: "string" };
  const parameters = names.map((name) => ({ name, in: "path", required: true, schema }));
  return {
    summary: contract.summary,
    ...(parameters.length ? { parameters } : {}),
    ...(contract.request
      ? { requestBody: { required: true, content: content(contract.request, "input") } }
      : {}),
    responses: Object.fromEntries(
      Object.entries(contract.responses).map(([status, response]) => [
        status,
        { description: `HTTP ${status}`, content: content(response, "output") },
      ]),
    ),
  };
}

export function openApi(contracts: readonly RouteContract[]) {
  const paths: Record<string, Record<string, ReturnType<typeof operation>>> = {};
  for (const contract of contracts) {
    const path = contract.path.replace(/\/:([^/]+)/g, "/{$1}");
    const methods = (paths[path] ??= {});
    const method = contract.method.toLowerCase();
    if (methods[method]) throw new Error(`Duplicate contract ${contract.method} ${contract.path}`);
    methods[method] = operation(contract);
  }
  return { openapi: "3.1.0", info: { title: "Paws API", version: "1.0.0" }, paths };
}
