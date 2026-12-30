const SECRETS: readonly [RegExp, string][] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, "[redacted]"],
  [/lin_(?:api|oauth|wh)_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/sk-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/xox[abposr]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/AKIA[0-9A-Z]{16}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, "$1 [redacted]"],
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
];

const NAMED_SECRET =
  /\b([\w-]{0,80}(?:api[_-]?key|passwd|password|secret|token|authorization|cookie|credential|private[_-]?key)[\w-]*["']?\s*[:=]\s*)(\[redacted\]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)/gi;

function hideRandom(token: string): string {
  if (/^(?:[a-f0-9]{7,40}|[a-f0-9]{64}|[0-7][0-9A-HJKMNP-TV-Z]{25})$/i.test(token)) return token;
  const counts = new Map<string, number>();
  for (const c of token) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const fraction = count / token.length;
    entropy -= fraction * Math.log2(fraction);
  }
  return entropy >= 3.8 ? "[redacted]" : token;
}

export function redactSecretShapes(text: string, scanEntropy = true): string {
  for (const [pattern, replacement] of SECRETS) text = text.replace(pattern, replacement);
  text = text.replace(NAMED_SECRET, (_match, prefix: string, value: string) => {
    const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
    return prefix + quote + "[redacted]" + quote;
  });
  return scanEntropy ? text.replace(/[a-zA-Z0-9_+-]{24,}={0,2}/g, hideRandom) : text;
}

const CODE_FENCE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)/g;

export function sanitizedContextText(text: string, maxBytes: number): string {
  let clean = text.replace(CODE_FENCE, "$1[code omitted]");
  clean = redactSecretShapes(clean);
  clean = clean.replace(/\r\n/g, "\n").trim();
  while (Buffer.byteLength(clean, "utf8") > maxBytes)
    clean = clean.slice(
      0,
      Math.floor((clean.length * maxBytes) / Buffer.byteLength(clean, "utf8")) - 1,
    );
  return clean;
}
