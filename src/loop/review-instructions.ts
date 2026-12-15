/** What the agent does with a review or comments it is restarted for. */
export const REVIEW_FIX_INSTRUCTION =
  "Fix what you are confident about. Before changing anything you are unsure of, ask the team with ask_team in this session and wait for the answer. Commit the fixes on this branch. Report on every entry of the reply list; Paws posts the replies and resolves the threads you fixed and the bot threads you answered. For every entry, report fixed with one line on how, or not changed with the reason, each in its own entry: one summary of what you fixed is not a reply.";
