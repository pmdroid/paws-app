const BYTES_PER_TOKEN = 2;
const PER_SEGMENT = 4;

export function estimateContextTokens(text: string): number {
  if (text === "") return 0;
  return Math.ceil(Buffer.byteLength(text, "utf8") / BYTES_PER_TOKEN) + PER_SEGMENT;
}
