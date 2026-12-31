import { parse, YAMLParseError } from "yaml";
import { issueProblems } from "../issue-flows";
import { Definition, outOfBlock, problems, words, type Kit } from "./definition";

export const FOLDER = "workflows";

function yaml(text: string): unknown {
  try {
    return parse(text);
  } catch (error) {
    if (error instanceof YAMLParseError)
      throw new Error(error.message.split("\n")[0], { cause: error });
    throw error;
  }
}

/* Invariant: Gives the workflow with its defaults, or throws with everything that is wrong. */
export function readDefinition(kit: Kit, text: string, id: string): Definition {
  const read = Definition.safeParse(yaml(text));
  if (!read.success) throw new Error(words(read.error, "file"));
  const wrong = [
    ...problems(kit, read.data),
    ...issueProblems(id, read.data),
    ...outOfBlock(read.data),
  ];
  if (wrong.length) throw new Error(wrong.join(" "));
  return read.data;
}
