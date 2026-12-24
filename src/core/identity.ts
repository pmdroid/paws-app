export function isIssueKey(key: string): boolean {
  return (
    typeof key === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(key) &&
    !key.includes("..") &&
    !key.endsWith(".") &&
    !key.toLowerCase().endsWith(".lock")
  );
}

export function isClosingLine(line: string): boolean {
  return (
    typeof line === "string" &&
    line.length <= 512 &&
    line.trim().length > 0 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)
  );
}

export type IssueRef = {
  provider: string;
  externalId: string;
  key: string;
  url?: string;
};

export const LINEAR_PROVIDER = "linear";
