import { githubIssuesTracker } from "../../../src/plugins/builtins/github-issues";

/* Why: One source for both copies while Paws still ships GitHub Issues. The code moves here when the bundled copy goes. */
export default () => githubIssuesTracker;
