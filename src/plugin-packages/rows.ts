import Ajv2020 from "ajv/dist/2020";
import type { Collection } from "../plugins";
import { canonicalJson } from "../runner-protocol";
import { sha256 } from "./manifest";

const MAX_ROW_BYTES = 64 * 1024;
/* Why: Postgres can't keep a null character or half a character in JSON. */
const NOT_STORABLE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/;

const checks = new WeakMap<Collection, (value: unknown) => boolean>();
function checkOf(of: Collection) {
  let check = checks.get(of);
  if (!check) checks.set(of, (check = new Ajv2020({ strict: false }).compile<unknown>(of.schema)));
  return check;
}

export const rowHash = (value: unknown) => sha256(Buffer.from(canonicalJson(value)));

/* Security: A plugin's code isn't trusted to keep its own rules, so every value passes here before it is saved. */
export function checkRow(
  of: Collection,
  value: unknown,
):
  | Readonly<{ value: object; hash: string }>
  | Readonly<{ kind: "invalid" | "too_large"; reason: string }> {
  const text = canonicalJson(value) ?? "null";
  if (Buffer.byteLength(text) > MAX_ROW_BYTES)
    return { kind: "too_large", reason: "A row can hold 64 KiB at most." };
  const saved: unknown = JSON.parse(text);
  if (NOT_STORABLE.test(text) || !checkOf(of)(saved))
    return { kind: "invalid", reason: `The value doesn't fit the rows of "${of.name}".` };
  return { value: saved as object, hash: rowHash(saved) };
}
