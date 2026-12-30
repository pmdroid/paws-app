import { useEffect, useState } from "react";
import { AGENTS_API_PATH, type InstalledAgentsResponse } from "../agents";
import { journalCaught } from "../journal";
import { Button } from "./ui/button";

type Allowance = { inUse: number; limit: number; grantEndsAt: number | null };
type Facts = { workspacePays?: boolean; issueVms?: boolean };
type Review = { agents?: string; allowance?: Allowance; setup?: Facts };

export function Review({ member }: { member: boolean }) {
  const [attempt, retry] = useState(0);
  const [data, set] = useState<Review>({});
  useEffect(() => {
    const controller = new AbortController();
    const read = async <T,>(path: string, add: (value: T) => Review) => {
      try {
        const result = await fetch(path, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (result.ok) {
          const next = add((await result.json()) as T);
          if (!controller.signal.aborted) set((current) => ({ ...current, ...next }));
        }
      } catch (caught) {
        if (!controller.signal.aborted) journalCaught(caught, "onboarding.review", null);
      }
    };
    void read<InstalledAgentsResponse>(AGENTS_API_PATH, ({ agents }) => ({
      agents: agents.map((a) => a.label).join(", ") || "None active",
    }));
    void read<Facts>("/api/setup", (setup) => ({ setup }));
    if (member)
      void read<{ allowance: Allowance }>("/api/runners/issue-vms", ({ allowance }) => ({
        allowance,
      }));
    return () => controller.abort();
  }, [attempt, member]);
  const { agents, setup, allowance } = data;
  return (
    <>
      <div className="guide-row">
        <strong>Agent plugins</strong>
        <span>{agents ?? "Unavailable"}</span>
      </div>
      <div className="guide-row">
        <strong>Agent accounts</strong>
        <span>
          {!setup
            ? "Unavailable"
            : setup.workspacePays
              ? "Provided by your workspace"
              : "Sign in later in My settings"}
        </span>
      </div>
      {member && (
        <div className="guide-row">
          <strong>VM allowance</strong>
          <span>
            {allowance ? (
              <>
                {allowance.inUse} of {allowance.limit} in use
                {allowance.grantEndsAt !== null && (
                  <small>Grant ends {new Date(allowance.grantEndsAt).toLocaleString()}</small>
                )}
              </>
            ) : (
              "Unavailable"
            )}
          </span>
        </div>
      )}
      {member && allowance?.limit === 0 ? (
        <p>Ask an admin for a VM allowance before starting cloud work.</p>
      ) : member && allowance && allowance.inUse >= allowance.limit ? (
        <p>All slots are in use. Work will wait for a free slot.</p>
      ) : null}
      {setup?.issueVms === false && (
        <p>Runner setup is still pending. You can open the workspace now.</p>
      )}
      {(!agents || !setup || (member && !allowance)) && (
        <Button variant="outline" onClick={() => retry(attempt + 1)}>
          Refresh access
        </Button>
      )}
    </>
  );
}
