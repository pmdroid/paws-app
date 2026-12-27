import { createJiraIssueSource, type JiraIssueSourceOptions } from "./plugin";

export default function plugin(_host: unknown, options: JiraIssueSourceOptions = {}) {
  return createJiraIssueSource(options);
}
