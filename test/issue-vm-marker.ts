import { tmpdir } from "node:os";
import { join } from "node:path";
import { useIssueVmMarker } from "../src/runner-execution";

/* Why: Paws runs these tests on issue VMs too. There the real marker would hold the tests to the
 * rules for that VM's own sign-ins, and their homes break those rules. */
useIssueVmMarker(join(tmpdir(), "no-issue-vm"));
