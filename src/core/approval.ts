export type ApprovalFile = { id: string; sha256: string };

export type ApprovalItem =
  | { kind: "image" | "video"; title: string; file: ApprovalFile }
  | {
      kind: "compare";
      title: string;
      before: ApprovalFile;
      after: ApprovalFile;
      difference?: ApprovalFile;
    }
  | { kind: "text"; title: string; text: string }
  | { kind: "preview"; title: string };

export type Approval = { question: string; show: ApprovalItem[]; draw?: true };

/* Invariant: The digest names everything that the person decided on. A request or an answer with another digest counts for nothing. */
export type RecordedApproval = Approval & { digest: string };
