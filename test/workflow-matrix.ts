import { rows } from "../.agents/skills/verify-paws/matrix";

export function matrixTable(header: "Stored" | "Event" | "Condition") {
  const start = rows.findIndex(([label]) => label === header);
  if (start < 0) throw new Error(`Missing workflow table: ${header}`);
  const next = rows.findIndex(([label], index) => index > start + 1 && label?.startsWith("---"));
  return rows
    .slice(start + 2, next < 0 ? undefined : next - 1)
    .map((row) => row.map((cell) => cell.replace(/^`(.*)`$/, "$1")));
}
