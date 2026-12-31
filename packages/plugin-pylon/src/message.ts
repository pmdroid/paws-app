import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Report, SignedRequest } from "../../../src/plugins/api";

const MAX_AGE_MS = 5 * 60_000;
const MAX_TEXT_BYTES = 16 * 1024;

/* Security: The signature covers the time and the exact bytes, so an old or a changed message fails. Null means that it isn't signed for this moment. */
export function signedAt({ headers, body, receivedAtMs }: SignedRequest, key: string) {
  const time = headers["x-pylon-timestamp"] ?? "";
  const signature = headers["x-pylon-signature-v2"] ?? "";
  if (!/^\d{1,12}$/.test(time) || !/^[a-f0-9]{64}$/i.test(signature)) return null;
  if (Math.abs(receivedAtMs - Number(time) * 1000) > MAX_AGE_MS) return null;
  const expected = createHmac("sha256", key).update(`${time}.`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex")) ? Number(time) : null;
}

/* Why: The database takes neither a NUL character nor half of a character pair. */
const text = z.string().transform((value) => value.replaceAll("\0", "").toWellFormed());
const Message = z.object({
  route: text.pipe(z.string().min(1).max(100)),
  id: text.pipe(z.string().min(1).max(200)),
  title: text,
  number: text.default(""),
  body: text.default(""),
  link: text.default(""),
});
const Ping = z.object({ data: z.object({ type: z.literal("ping") }) });

export type Ticket = Readonly<{
  route: string;
  id: string;
  report: z.output<typeof Report.schema>;
}>;
type Problem = Readonly<{ problem: string }>;

function jsonOf(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
}

/* Invariant: Null for the message of Pylon's Test button. */
export function ticketOf(body: Uint8Array): Ticket | Problem | null {
  const json = jsonOf(body);
  if (json === undefined) return { problem: "The message isn't valid JSON." };
  if (Ping.safeParse(json).success) return null;
  const parsed = Message.safeParse(json);
  if (!parsed.success)
    return { problem: "The message needs a route, an id and a title, each as text." };
  const { route, id, title, number, body: said, link } = parsed.data;
  const bytes = Buffer.from(said);
  // Why: The cut can fall into a character, so what is left of it goes too.
  const kept = bytes
    .subarray(0, MAX_TEXT_BYTES)
    .toString()
    .replace(/\uFFFD+$/, "");
  const words = title.replace(/\s+/g, " ").trim() || `Ticket ${number || id}`;
  return {
    ...{ route, id },
    report: {
      source: "Pylon",
      title: words.slice(0, 500).toWellFormed(),
      // Why: Undefined takes away what an earlier message had.
      number: number.slice(0, 50).toWellFormed() || undefined,
      link: link.startsWith("https://") && link.length <= 2000 ? link : undefined,
      text:
        bytes.length > MAX_TEXT_BYTES
          ? `${kept}\n\n[Paws cut the rest of this ticket. Read it in Pylon.]`
          : said,
    },
  };
}
