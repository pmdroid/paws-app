export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function clipBytes(text: string, limit: number, suffix = ""): string {
  if (byteLength(text) <= limit) return text;
  const budget = limit - byteLength(suffix);
  if (budget <= 0) return byteLength(suffix) <= limit ? suffix : "";
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += byteLength(char);
    if (used > budget) break;
    end += char.length;
  }
  return `${text.slice(0, end)}${suffix}`;
}
