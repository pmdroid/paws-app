import type { ChangeComment, CodeHost, HostThread } from "../src/plugins";

/* Why: The comments and threads of a pull request in memory, with what Paws wrote there. */
export function createFeedbackHost(threads: readonly HostThread[] = []) {
  const fake = {
    replies: [] as { threadId: string; body: string }[],
    comments: [] as { prNumber: number; body: string }[],
    resolved: [] as string[],
    reactions: [] as { on: "review" | "conversation"; commentId: number }[],
    reads: 0,
  };
  const ready = <T>(value: T) => ({ state: "ready", value }) as const;
  const written = (id: string, body: string): ChangeComment => ({
    id,
    kind: "conversation",
    author: { login: "paws-test[bot]", bot: true },
    body,
    url: `https://github.com/acme/one/pull/7#${id}`,
    createdAt: 1,
  });
  const host = {
    changes: {
      comment: async ({ number }, body) => {
        fake.comments.push({ prNumber: number, body });
        return ready(written(String(fake.comments.length), body));
      },
      comments: async ({ number }) => {
        fake.reads += 1;
        return ready(
          fake.comments
            .map(({ prNumber, body }, index) => ({ prNumber, ...written(String(index + 1), body) }))
            .filter(({ prNumber }) => prNumber === number),
        );
      },
      editComment: async (_, id, body) => {
        const comment = fake.comments[Number(id) - 1];
        if (!comment) return { state: "refused", message: "The comment doesn't exist." };
        comment.body = body;
        return ready(written(id, body));
      },
    },
    threads: {
      list: async () => ({ known: true, value: threads }),
      reply: async (_, threadId, body) => {
        fake.replies.push({ threadId, body });
        return ready(written(`reply-${fake.replies.length}`, body));
      },
      resolve: async (_, threadId) => {
        fake.resolved.push(threadId);
        return ready(null);
      },
    },
  } satisfies {
    changes: Pick<CodeHost["changes"], "comment" | "comments" | "editComment">;
    threads: CodeHost["threads"];
  };
  return {
    ...fake,
    reads: () => fake.reads,
    host,
    reactToComment: async (commentId: number, on: "review" | "conversation") => {
      fake.reactions.push({ on, commentId });
    },
  };
}
