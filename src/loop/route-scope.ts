import { routeFits, type RiskClassification } from "../core";

export function routeScopeExceeded(input: {
  route: { paths: readonly string[]; maxFiles: number; maxLines: number };
  changed: readonly string[] | null;
  lines: number | null;
  risk: RiskClassification | null;
}): string | null {
  const { risk, changed, lines } = input;
  if (risk === null) return "The change's risk is unclassified.";
  if (risk.tier === "high") return `${risk.paths[0] ?? "The change"} is a high-risk path.`;
  if (changed === null) return "The changed paths could not be read.";
  if (lines === null) return "The changed lines could not be read.";
  const fit = routeFits(input.route, { paths: changed, lines }, []);
  return fit.fits ? null : fit.reason;
}

export function numstatLines(output: string): number | null {
  let sum = 0;
  for (const line of output.split("\n").filter((entry) => entry.trim() !== "")) {
    const [added = "", removed = ""] = line.split("\t");
    if (!/^\d+$/.test(added) || !/^\d+$/.test(removed)) return null;
    sum += Number(added) + Number(removed);
  }
  return sum;
}
