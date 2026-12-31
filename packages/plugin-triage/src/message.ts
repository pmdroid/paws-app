import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { SignedRequest } from "../../../src/plugins/api";

const MAX_AGE_MS = 5 * 60_000;
const MAX_TEXT_BYTES = 16 * 1024;

/* Security: The signature covers the time and the exact bytes, so an old or a changed message fails. */
export function isSigned({ headers, body, receivedAtMs }: SignedRequest, key: string) {
  const time = headers["x-pylon-timestamp"] ?? "";
  const signature = headers["x-pylon-signature-v2"] ?? "";
  if (!/^\d{1,12}$/.test(time) || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  if (Math.abs(receivedAtMs - Number(time) * 1000) > MAX_AGE_MS) return false;
  const expected = createHmac("sha256", key).update(`${time}.`).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

/* Why: The database takes neither a NUL character nor half of a character pair. */
const text = z.string().transform((value) => value.replaceAll("\0", "").toWellFormed());
const Message = z.object({
  id: text.pipe(z.string().min(1).max(200)),
  title: text,
  number: text.default(""),
  body: text.default(""),
  link: text.default(""),
  tags: text.default(""),
});
const Ping = z.object({ data: z.object({ type: z.literal("ping") }) });

export type Ticket = Readonly<{
  id: string;
  tags: readonly string[];
  facts: Readonly<{ ticket: string; number?: string; link?: string; text: string }>;
}>;

/* Invariant: Null for the message of Pylon's Test button. A message without a ticket throws, so Pylon shows the failure. */
export function ticketOf(body: Uint8Array): Ticket | null {
  const json: unknown = JSON.parse(new TextDecoder().decode(body));
  if (Ping.safeParse(json).success) return null;
  const parsed = Message.safeParse(json);
  if (!parsed.success) throw new Error("The message holds no ticket.");
  const { id, title, number, body: said, link, tags } = parsed.data;
  const bytes = Buffer.from(said);
  // Why: The cut can fall into a character, so what is left of it goes too.
  const kept = bytes
    .subarray(0, MAX_TEXT_BYTES)
    .toString()
    .replace(/\uFFFD+$/, "");
  const words = title.replace(/\s+/g, " ").trim() || `Ticket ${number || id}`;
  return {
    id,
    tags: tags.split(",").map((tag) => tag.trim()),
    facts: {
      ticket: words.slice(0, 500).toWellFormed(),
      ...(number ? { number: number.slice(0, 50).toWellFormed() } : {}),
      ...(link.startsWith("https://") && link.length <= 2000 ? { link } : {}),
      text:
        bytes.length > MAX_TEXT_BYTES
          ? `${kept}\n\n[Paws cut the rest of this ticket. Read it in Pylon.]`
          : said,
    },
  };
}
