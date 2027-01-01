import { redactAgentText } from "../../runner-protocol";

/* Why: Paws shows at most 4,000 characters of a check's reason, and the end of an output says what failed. */
const TAIL = 3_500;

export function outputTail(text: string): string {
  const said = redactAgentText(text).trim();
  return said.length > TAIL ? `…${said.slice(-TAIL)}` : said;
}

/* Invariant: The message is shown to people as it is, so it holds only redacted output. */
export class BrowserCheckFailure extends Error {
  constructor(message: string, output = "") {
    const tail = outputTail(output);
    super(redactAgentText(message) + (tail ? `\n${tail}` : ""));
  }
}
