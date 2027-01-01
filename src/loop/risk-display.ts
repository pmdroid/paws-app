import {
  getCandidateRiskSteps,
  getRiskFixSteps,
  latestCandidateRiskSteps,
  outsideOriginSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";
import { outsideWorkReason, riskApprovalsSteps, riskGateOn } from "./risk-approval";
import type { HumanApproval } from "./risk-approval";

export type RiskDisplay = { head: string; detail: string };

const APPROVED = "Approved: a person approved this commit";
const CARRIED = "Approved: an earlier human approval carries over";
const IN_CHECK = "Approved: a person approved these files in a check";

/* Invariant: Only says what the merge gate found. The gate reads everything again before a merge, so what is remembered here never lets anything through. */
export class RiskDisplayReader {
  private readonly heads = new Map<string, { head: string; approval?: HumanApproval }>();

  constructor(
    private readonly options: {
      store: Db;
      publicUrl?: string | null;
      journal?: (line: string) => void;
    },
  ) {}

  remember(itemId: string, head: string, approval?: HumanApproval): void {
    this.heads.set(itemId, { head, ...(approval ? { approval } : {}) });
  }

  async read(itemId: string, head?: string): Promise<RiskDisplay | null> {
    try {
      return await this.options.store.run((q) => this.readSteps(q, itemId, head));
    } catch (error) {
      journalCaught(error, "risk-display.read", itemId, undefined, this.options.journal);
      return head ? { head, detail: "Manual approval required" } : null;
    }
  }

  *readSteps(q: Q, itemId: string, asked?: string): Steps<RiskDisplay | null> {
    const seen = this.heads.get(itemId);
    const head = asked ?? seen?.head ?? (yield* latestCandidateRiskSteps(q, itemId))?.head;
    if (!head) return null;
    const outside = yield* outsideOriginSteps(q, itemId);
    if (outside !== null)
      return {
        head,
        detail: (yield* riskApprovalsSteps(q, itemId)).some((ask) => ask.headCommit === head)
          ? APPROVED
          : `Manual approval required: ${outsideWorkReason(outside, itemId)}`,
      };
    const risk = yield* getCandidateRiskSteps(q, itemId, head);
    if (risk?.tier === "normal") return null;
    if (!riskGateOn(this.options.publicUrl))
      return { head, detail: "Risk gate is off: approval is not required" };
    const approvals = yield* riskApprovalsSteps(q, itemId);
    if (approvals.some((ask) => ask.headCommit === head)) return { head, detail: APPROVED };
    const approval = seen?.head === head ? seen.approval : undefined;
    if (approval?.kind === "check") return { head, detail: IN_CHECK };
    const fix = yield* getRiskFixSteps(q, itemId, head);
    const from = approval?.head ?? (fix?.paths.length === 0 ? fix.approvedHead : undefined);
    if (from && approvals.some((ask) => ask.headCommit === from)) return { head, detail: CARRIED };
    return { head, detail: "Manual approval required" };
  }
}
