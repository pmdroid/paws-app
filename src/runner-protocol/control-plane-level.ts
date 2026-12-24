import { z } from "zod";
import { MINIMUM_RUNNER_VERSION } from "./versions";

export const CONTROL_PLANE_PROTOCOL_LEVEL = MINIMUM_RUNNER_VERSION.join(".");

// Why: Refused paths by response. Held here, so no listener setup can send them to a runner.
const rejectedFields = new WeakMap<Response, string>();

// Security: Field names come from the request body, so only a bounded, plain form reaches the log.
function fieldName(path: readonly PropertyKey[]): string {
  const name = path.join(".").replace(/[^\w.-]/g, "?");
  return name.slice(0, 128) || "(root)";
}

export function withRejectedFields(response: Response, error: unknown): Response {
  if (error instanceof z.ZodError) {
    const fields = error.issues.flatMap((issue) =>
      issue.code === "unrecognized_keys"
        ? issue.keys.map((key) => fieldName([...issue.path, key]))
        : [fieldName(issue.path)],
    );
    rejectedFields.set(response, fields.slice(0, 8).join(","));
  }
  return response;
}

export function takeRejectedFields(response: Response): string {
  const fields = rejectedFields.get(response);
  return fields ? ` rejected fields: ${fields}` : "";
}
