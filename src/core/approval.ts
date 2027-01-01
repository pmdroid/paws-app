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
  /* Why: `once` marks a text that only explains this commit, such as a review's result. An approval that a later commit keeps doesn't rest on it. */
  | { kind: "text"; title: string; text: string; once?: true }
  | { kind: "preview"; title: string };

export type Approval = { question: string; show: ApprovalItem[]; draw?: true };

/* Invariant: The digest names everything that the person decided on. A request or an answer with another digest counts for nothing. */
export type RecordedApproval = Approval & {
  digest: string;
  /* Invariant: Only on a check that read its own changed files. Its digest leaves out the commit, so the answer also counts for a later one whose files have the same content. */
  changes?: { digest: string; files: ChangedContent[] };
};

/* Invariant: `content` is the file's mode and Git object, or "removed". */
export type ChangedContent = { path: string; content: string };
