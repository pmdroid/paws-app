import { getCloseoutProgressSteps, recoveryQuestionsSteps, type Db } from "../db";
import { journal } from "../journal";
import { redactAgentText } from "../runner-protocol";
import type { FailoverAttempt } from "./failover";

export async function recoveryPrompt(input: {
  store: Db;
  itemId: string;
  runId: string;
  base: string | undefined;
  wip: string | undefined;
  continued: boolean;
  prompt: string;
  recovery: NonNullable<Parameters<FailoverAttempt>[4]>;
}): Promise<string> {
  const { store, itemId, runId, base, wip, continued, prompt, recovery } = input;
  const { error, basePrompt } = recovery;
  const reason = error.usageLimit
    ? "usage limit"
    : error.handedOver
      ? "handover"
      : error.bindingId
        ? "account failure"
        : "runner failure";
  let note = "";
  if (!continued) {
    const { closeout, questions } = await store.run(function* (q) {
      return {
        closeout: yield* getCloseoutProgressSteps(q, itemId),
        questions: yield* recoveryQuestionsSteps(q, runId),
      };
    });
    const oneLine = (text: string) => redactAgentText(text).replace(/\s+/g, " ").trim();
    const checks = closeout?.steps.filter(({ state }) =>
      ["failed", "blocked", "exhausted"].includes(state),
    );
    const failures = (withReasons: boolean) =>
      checks
        ?.map(({ id, state, detail, timeoutReason, exitCode }) => {
          const why = detail || timeoutReason || (exitCode === null ? state : `exit ${exitCode}`);
          return `\n- ${id}${withReasons ? `: ${oneLine(why)}` : ""}`;
        })
        .join("") ?? "";
    const header = [
      "Recovery note",
      `Previous attempt stopped: ${reason}. ${oneLine(error.message).slice(0, 1000)}`,
      `Task base commit: ${base ?? "unavailable"}`,
      `Workspace WIP commit: ${wip ?? "unavailable"}`,
      ...(closeout ? [`Latest Closeout outcome: ${closeout.decision}`] : []),
    ].join("\n");
    const instructions =
      wip && base && wip !== base
        ? `This workspace already contains the interrupted work. Before editing, run \`git diff --stat ${base}\`, read the changed files, and re-run the checks relevant to them. Treat the WIP commit as unfinished: it has not passed Closeout.`
        : "Inspect the workspace and re-run the checks relevant to any changed files before continuing.";
    const questionText = questions
      .map(
        ({ body, answer }) =>
          `\n- ${oneLine(body)}${answer === null ? " (open)" : `\n  Answer: ${oneLine(answer)}`}`,
      )
      .join("");
    const questionsSection = questionText ? `\nQuestions in this run:${questionText}` : "";
    const available = 6000 - header.length - instructions.length - 2;
    const details = failures(true) + questionsSection;
    note = `${header}${(details.length <= available ? details : failures(false) + questionsSection).slice(0, available)}\n\n${instructions}`;
  }
  journal(
    `failover recovery item=${itemId} reason=${reason.replaceAll(" ", "_")} wip=${wip ?? "none"} session=${continued ? "continued" : "new"} note_chars=${note.length}`,
  );
  return continued ? prompt : [basePrompt, note].filter(Boolean).join("\n\n");
}
