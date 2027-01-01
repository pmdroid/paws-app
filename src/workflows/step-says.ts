import type { FixedWords, WorkflowSaid } from "../db";
import { storable } from "../core";
import { journalCaught } from "../journal";
import { wordsOf, type StepProblem, type StepStates } from "../plugins";
import { redactAgentText } from "../runner-protocol";

/* Invariant: The step as its workflow file has it. */
type File = Readonly<{ says?: Readonly<Record<string, string>> | undefined }>;
const saysOf = ({ says = {} }: File, state: string) =>
  Object.hasOwn(says, state) ? says[state] : undefined;

/* Invariant: The words that count while the step itself said nothing. They are saved with the run, so they outlive the plugin. */
export function fixedWords(states: StepStates = {}, file: File): FixedWords {
  const of = (state: string) => {
    const came = wordsOf(states, state, {}, { says: saysOf(file, state) });
    return typeof came === "string" ? null : came.words;
  };
  return { running: of("running"), asking: of("asking") };
}

const MINUTE = 60_000;
const NEW_STATES = 12;
const SAME_STATE_MS = 5_000;
const MOST_REFUSED = 20;

export type Speaking = Readonly<{
  states: StepStates | undefined;
  file: File;
  /* Security: What the step read so far. It grows while the step runs. */
  secrets: readonly string[];
  save(said: WorkflowSaid): Promise<void>;
  now(): number;
  later?(run: () => void, ms: number): () => void;
}>;
const timer = (run: () => void, ms: number) => {
  const held = setTimeout(run, ms);
  return () => clearTimeout(held);
};

/* Invariant: The words of one try. They never fail, stop or steer the step, and only the newest ones count. What comes too fast
 * is kept until there is room or the try ends, and a result always waits for the end.
 */
export function createSpeaker({ states = {}, file, secrets, save, now, later = timer }: Speaking) {
  let newest: WorkflowSaid | null = null;
  let last: Readonly<{ state: string; at: number }> | null = null;
  let changes: number[] = [];
  let saving = false;
  let working = Promise.resolve();
  let closed = false;
  let wake = () => {};
  const refused = new Set<string>();
  const problems = new WeakMap<object, WorkflowSaid | null>();

  const roomAt = (state: string) => {
    if (last?.state === state) return last.at + SAME_STATE_MS;
    return changes.length < NEW_STATES ? 0 : changes.at(-NEW_STATES)! + MINUTE;
  };
  async function work() {
    saving = true;
    wake();
    while (newest && newest.means !== "result") {
      if (closed) break;
      const said = newest;
      const at = now();
      const wait = roomAt(said.state) - at;
      if (wait > 0) {
        wake = later(go, wait);
        break;
      }
      if (last?.state !== said.state) changes = [...changes, at].slice(-NEW_STATES);
      last = { state: said.state, at };
      newest = null;
      try {
        await save(said);
      } catch (error) {
        // Why: The step goes on without its words. They come with the next ones, or with its end.
        journalCaught(error, "workflows.say", null);
        newest ??= said;
        break;
      }
    }
    saving = false;
  }
  function go() {
    if (!saving) working = work();
  }
  const wordsFor = (state: string, facts: unknown, may: readonly WorkflowSaid["means"][]) => {
    const came = wordsOf(states, state, facts, { says: saysOf(file, state), secrets });
    if (typeof came === "string" || may.includes(came.words.means)) return came;
    return `The state "${state}" means "${came.words.means}", so the step can't use it here.`;
  };
  /* Why: A step can say something wrong every second, and the wrong name can be any text. */
  function refuse(reason: string) {
    if (refused.has(reason) || refused.size === MOST_REFUSED) return;
    refused.add(reason);
    const why = storable(redactAgentText(reason, secrets), 300);
    journalCaught(new Error(why), "workflows.say", null);
  }

  return {
    async say(state: string, facts: unknown, more?: Readonly<{ until?: number }>): Promise<void> {
      if (closed) return;
      const came = wordsFor(state, facts, ["working", "waiting", "result"]);
      if (typeof came === "string") return refuse(came);
      const until = Number.isSafeInteger(more?.until) ? more!.until! : null;
      newest = { ...came.words, facts: came.facts, until };
      go();
      await working;
    },
    /* Invariant: The step throws it. Words that don't fit still give a failure, with the reason. */
    problem(state: string, facts: unknown): StepProblem {
      const came = wordsFor(state, facts, ["problem"]);
      const said = typeof came === "string" ? null : came;
      const error = Object.assign(new Error(said?.words.line ?? String(came)), {
        ...{ state, facts: said?.facts ?? {} },
      });
      problems.set(error, said && { ...said.words, facts: said.facts, until: null });
      return error;
    },
    /* Invariant: Null for every error that `problem` didn't make. Such an error is tried again. */
    thrown(error: unknown): Readonly<{ said: WorkflowSaid | null }> | null {
      const said = problems.get(error as object);
      return said === undefined ? null : { said };
    },
    /* Invariant: Nothing is said after it. Gives what still has to be saved with the end of this try. */
    async close(): Promise<WorkflowSaid | null> {
      closed = true;
      wake();
      await working;
      return newest;
    },
  };
}
