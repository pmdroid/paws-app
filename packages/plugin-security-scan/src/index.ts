import {
  definePlugin,
  PLUGIN_API_VERSION,
  type StagePlugin,
  type VerifyContext,
  type VerifyInput,
  type VerifyVerdict,
} from "../../../src/plugins/api";
import { newFindings, packageFindings, secretFindings, type SecurityFinding } from "./reports";
import { tools } from "./tools";

const definition = definePlugin({
  name: "security-scan",
  kind: "stage",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: ["runTool", "storeEvidence", "reportProgress"],
  tools,
  configSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      osv: {
        type: "boolean",
        default: false,
        description: "Send dependency names and versions to osv.dev for vulnerability scanning.",
      },
      minimumSeverity: {
        type: "string",
        enum: ["critical", "high", "medium", "low"],
        default: "high",
      },
      acceptedFindings: {
        type: "array",
        items: { type: "string", pattern: "^[a-f0-9]{64}$" },
        default: [],
      },
    },
  },
});
type Need = (typeof definition.needs)[number];
const levels = ["critical", "high", "medium", "low"] as const;
const sha = /^[a-f0-9]{40}$/;
const toolDir = "${toolDir}";
const secretArgs = (range?: string) => [
  range ? "git" : "dir",
  "--no-banner",
  "--no-color",
  "--redact=100",
  "--ignore-gitleaks-allow",
  "--config",
  toolDir + "/scan.toml",
  "--gitleaks-ignore-path",
  toolDir + "/ignore",
  "--report-format",
  "template",
  "--report-template",
  toolDir + "/report.tmpl",
  "--report-path",
  "/dev/stdout",
  "--exit-code",
  "1",
  ...(range ? ["--log-opts", range] : []),
  ".",
];
const packageArgs = [
  "scan",
  "source",
  "--recursive",
  "--no-ignore",
  "--no-resolve",
  "--no-call-analysis=all",
  "--x-disable-plugins=directory",
  "--config",
  toolDir + "/osv.toml",
  "--format",
  "cyclonedx-1",
  "--all-packages",
  ".",
];
function config(input: VerifyInput) {
  const raw = input.config;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid security config");
  const data = raw as Record<string, unknown>;
  const minimumSeverity = data.minimumSeverity ?? "high";
  if (!levels.some((level) => level === minimumSeverity))
    throw new Error("Invalid security severity");
  if (data.osv !== undefined && typeof data.osv !== "boolean")
    throw new Error("Invalid OSV setting");
  const accepted = data.acceptedFindings ?? [];
  if (
    !Array.isArray(accepted) ||
    !accepted.every((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))
  )
    throw new Error("Invalid accepted findings");
  return {
    minimum: levels.findIndex((level) => level === minimumSeverity),
    osv: data.osv === true,
    accepted: accepted as string[],
  };
}
async function scan(
  context: Pick<VerifyContext, Need>,
  input: VerifyInput,
  on: "base" | "head",
  osv: boolean,
): Promise<SecurityFinding[]> {
  const secrets = async (range?: string) => {
    const result = await context.runTool({ tool: "gitleaks", args: secretArgs(range), on });
    if (![0, 1].includes(result.exitCode)) throw new Error("Secret scan blocked");
    const found = secretFindings(result.stdout);
    if ((result.exitCode === 1) !== found.length > 0)
      throw new Error("Unmatched secret finding status");
    return found;
  };
  const snapshot = await secrets();
  const history =
    on === "head" && input.base !== input.head ? await secrets(input.base + ".." + input.head) : [];
  const findings = [
    ...snapshot.filter(
      (finding) =>
        !history.some(
          ({ location, rule }) => location === finding.location && rule === finding.rule,
        ),
    ),
    ...history,
  ];
  if (!osv) return findings;
  const deps = await context.runTool({ tool: "osv-scanner", args: packageArgs, on });
  // Why: Exit 128 is documented by OSV as no packages found.
  if (deps.exitCode === 128) return findings;
  if (![0, 1].includes(deps.exitCode)) throw new Error("Dependency scan blocked");
  const vulnerable = packageFindings(deps.stdout);
  if ((deps.exitCode === 1) !== vulnerable.length > 0)
    throw new Error("Unmatched vulnerability status");
  return [...findings, ...vulnerable];
}
const plugin = {
  definition,
  phase: "verify",
  async run(input: VerifyInput, context: Pick<VerifyContext, Need>): Promise<VerifyVerdict> {
    if (!sha.test(input.base) || !sha.test(input.head))
      return { kind: "blocked", reason: "Security scan requires exact commit IDs." };
    try {
      const settings = config(input);
      await context.reportProgress(
        "Scanning the base and candidate for secrets and enabled dependency checks.",
      );
      const base = await scan(context, input, "base", settings.osv);
      const head = await scan(context, input, "head", settings.osv);
      const found = newFindings(head, base, settings.accepted);
      const evidence = found.length
        ? [
            await context.storeEvidence({
              displayName: "New security findings.json",
              source: new Blob([JSON.stringify(found)], { type: "application/json" }),
            }),
          ]
        : [];
      const blocking = found.filter(
        ({ severity }) => Number(severity.slice(1)) <= settings.minimum,
      );
      return blocking.length
        ? {
            kind: "send_back",
            findings: blocking.map(({ severity, location, explanation, key }) => ({
              severity,
              location,
              explanation,
              evidence: key,
            })),
            evidence,
          }
        : { kind: "pass", evidence };
    } catch {
      // Security: Never echo a scanner error; it might contain sensitive input.
      return {
        kind: "blocked",
        reason:
          "Security scan could not complete. Verify the pinned tools, trusted scanner settings, report format and (when enabled) OSV network access.",
      };
    }
  },
} satisfies StagePlugin<Need>;
export default () => plugin;
