import { useEffect, useRef, useState } from "react";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { Button } from "./ui/button";
import { SettingsRow } from "./ui/design";

const LATE_MS = 60_000;
const ASK_AGAIN_MS = 1_000;

type RestartState = {
  refusal: string | null;
  instance: string;
  live: string[];
  working: number;
};
type Ask = { working: number; processes: number };

function whatHappens({ working, processes }: Ask): string {
  const work =
    working === 0
      ? "No work is running."
      : `${working === 1 ? "One piece of work is" : `${working} pieces of work are`} running. ${working === 1 ? "It goes" : "They go"} on after the restart.`;
  const all = processes > 1 ? ` All ${processes} processes of this Paws restart.` : "";
  return `Paws is away for a few seconds, for everyone who uses it. ${work}${all} This page comes back on its own.`;
}

/* Why: Paws can't say itself that it is gone, so the page asks until another start of Paws answers. */
async function backAgain(
  ask: () => Promise<Response>,
  before: readonly string[],
  signal: AbortSignal,
  late: () => void,
): Promise<void> {
  const started = Date.now();
  while (!signal.aborted) {
    const waited = Date.now() - started;
    if (waited > LATE_MS) late();
    try {
      const response = await ask();
      // Why: Only a new Paws asks this page to sign in again.
      if (response.status === 401) return;
      if (response.ok) {
        const { instance, live } = (await response.json()) as RestartState;
        const others = live.some((id) => before.includes(id));
        if (!before.includes(instance) && (!others || waited > LATE_MS)) return;
      }
    } catch (caught) {
      journalCaught(caught, "restart-paws.wait", null);
    }
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
  }
}

export function RestartPaws({
  engine,
  hint,
  needed = false,
  reload = () => window.location.reload(),
}: {
  engine: string;
  hint: string;
  needed?: boolean;
  reload?: () => void;
}) {
  const [state, setState] = useState<RestartState>();
  const [step, setStep] = useState<"idle" | "asking" | "restarting" | "late">("idle");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const running = useRef(false);
  const left = useRef<AbortController>(null);
  const call = (method: "GET" | "POST") =>
    fetch(new URL("/api/settings/restart", engine), {
      method,
      cache: "no-store",
      headers: { "x-paws-csrf": readCsrfToken(document) },
      signal: AbortSignal.timeout(10_000),
    });
  const load = async () => {
    const response = await call("GET");
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error || "Paws didn’t answer. Try again.");
    setState(answer);
  };
  useEffect(() => {
    const controller = new AbortController();
    left.current = controller;
    void load().catch((caught) => journalCaught(caught, "restart-paws.load", null));
    return () => controller.abort();
  }, [engine]);
  const run = async (action: () => Promise<void>) => {
    // Why: A second press can come before the button is shown as disabled.
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (caught) {
      journalCaught(caught, "restart-paws.run", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const restart = () =>
    run(async () => {
      const response = await call("POST");
      const answer = await response.json();
      if (!response.ok) throw new Error(answer.error || "Paws didn’t restart. Try again.");
      setStep("restarting");
      const { signal } = left.current!;
      await backAgain(
        () => call("GET"),
        (answer as RestartState).live,
        signal,
        () => setStep("late"),
      );
      if (!signal.aborted) reload();
    });
  if (!state) return null;
  if (state.refusal !== null)
    return (
      <SettingsRow label="Restart Paws" hint={`${hint} ${state.refusal}`}>
        {null}
      </SettingsRow>
    );
  if (step === "restarting" || step === "late")
    return (
      <SettingsRow
        label={step === "late" ? "Paws hasn’t come back yet" : "Paws is restarting…"}
        hint={
          step === "late" ? (
            <span role="alert">
              It may have failed to start. The reason is in the terminal or the service log where
              Paws runs. If a plugin is the cause, start Paws with <code>PAWS_PLUGINS=off</code> and
              remove the plugin here. This page keeps trying.
            </span>
          ) : (
            <span role="status">This page comes back on its own.</span>
          )
        }
      >
        {null}
      </SettingsRow>
    );
  return (
    <SettingsRow
      label={step === "asking" ? "Restart Paws now?" : "Restart Paws"}
      hint={
        step === "asking"
          ? whatHappens({ working: state.working, processes: state.live.length })
          : hint
      }
    >
      <div className="settings-panel-actions">
        {error && <p role="alert">{error}</p>}
        {step === "asking" ? (
          <>
            <Button size="sm" type="button" disabled={busy} onClick={() => void restart()}>
              Restart now
            </Button>
            <Button
              variant="neutral"
              size="sm"
              type="button"
              disabled={busy}
              onClick={() => setStep("idle")}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            variant={needed ? undefined : "neutral"}
            size="sm"
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await load();
                setStep("asking");
              })
            }
          >
            Restart Paws
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}
