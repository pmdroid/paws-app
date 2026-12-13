import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { runProof, type Proof } from "../test/proofs/harness";

function guardLoopback(): string[] {
  const nativeFetch = globalThis.fetch;
  const network: string[] = [];
  globalThis.fetch = ((input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    network.push(url.href);
    if (url.hostname !== "127.0.0.1")
      throw new Error(`Non-loopback request refused: ${url.origin}`);
    return nativeFetch(input, init);
  }) as typeof fetch;
  return network;
}

type ProofResult = Awaited<ReturnType<typeof runProof>>;

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ");

function markdown(result: ProofResult): string {
  const list = (rows: string[]) => (rows.length ? rows.map((row) => `- ${row}`) : ["- none"]);
  return [
    `# Proof: ${result.name} — ${result.passed ? "PASS" : "FAIL"}`,
    "",
    result.summary,
    "",
    `Covers: ${result.covers.map((glob) => `\`${glob}\``).join(", ")}`,
    "",
    "## What was done",
    ...list(result.actions.map((entry) => entry.action)),
    "",
    "## Linear activity",
    ...list([
      ...result.linear.activities.map((entry) => `${entry.kind}: ${oneLine(entry.body)}`),
      ...result.linear.questions.map((entry) => `question: ${oneLine(entry.body)}`),
    ]),
    "",
    "## Linear issue changes",
    ...list(
      result.linear.issueChanges.map((entry) => `${entry.linearIssueId} → ${entry.stateType}`),
    ),
    "",
    "## GitHub calls",
    ...list(result.github.map((call) => `${call.method} ${call.path} → ${call.outcome}`)),
    "",
    "## Work item transitions",
    ...list(result.transitions.map((row) => `${row.from} → ${row.to} (${row.event})`)),
    "",
    "## Assertions",
    ...list(
      result.assertions.map((entry) => `${entry.passed ? "PASS" : "**FAIL**"} ${entry.name}`),
    ),
    "",
  ].join("\n");
}

if (import.meta.main) {
  const name = process.argv[2]!;
  const root = process.env.PAWS_VERIFY_ROOT;
  assert(root && realpathSync(root) === root && basename(root).startsWith("paws-verify-"));
  const evidence = process.env.PAWS_EVIDENCE_DIR!;
  const network = guardLoopback();
  const proof = (await import(`../test/proofs/${name}.ts`)).default as Proof;
  const result = await runProof(name, proof, root);
  const bundle = { ...result, network };
  mkdirSync(evidence, { recursive: true });
  writeFileSync(join(evidence, `proof-${name}.json`), JSON.stringify(bundle, null, 2));
  writeFileSync(join(evidence, `proof-${name}.md`), markdown(result));
  process.exit(result.passed ? 0 : 1);
}
