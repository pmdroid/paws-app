import { workspaceMemberSteps, type Db } from "./db";
import type { MemberVmRunnerControl } from "./member-vm";
import { createRunnerControl, type RunnerControl } from "./runner-control";
import { openRunnerAuthority } from "./runner-identity";

export function memberVmRunnerControl(options: {
  store: Db;
  dispatchRoot: string | null;
  listener: () => { port: number; control: RunnerControl } | undefined;
}): () => MemberVmRunnerControl | null {
  const { store } = options;
  let detached: RunnerControl | undefined;
  return () => {
    const listener = options.listener();
    if (!listener && options.dispatchRoot === null) return null;
    const control =
      listener?.control ??
      (detached ??= createRunnerControl({
        store,
        authority: openRunnerAuthority(options.dispatchRoot!),
        disconnect: () => undefined,
      }));
    return {
      ...(listener && { port: listener.port }),
      serverVersion: control.serverVersion(),
      mintEnrollment: async (member, input) =>
        control.createEnrollment(
          {
            workspaceId: member.workspaceId,
            userId: member.userId,
            role:
              (await store.run((q) => workspaceMemberSteps(q, member.workspaceId, member.userId)))
                ?.role ?? "member",
            authenticatedAt: Date.now(),
            teamIds: [],
          },
          input,
        ),
    };
  };
}
