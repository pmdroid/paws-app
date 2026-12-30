/* Why: Postgres can't keep a null character or half a character in JSON, and a cut can leave half of an emoji. */
export const storable = (text: string, most = text.length): string =>
  text.replaceAll("\0", "").slice(0, most).toWellFormed();
