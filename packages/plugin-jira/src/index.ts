import {
  createJiraIssueSource,
  type JiraIssueSourceOptions,
} from "../../../src/plugins/builtins/jira";

/* Why: One source for both copies while Paws still ships Jira. The code moves here when the bundled copy goes. */
export default function plugin(_host: unknown, options: JiraIssueSourceOptions = {}) {
  return createJiraIssueSource(options);
}
