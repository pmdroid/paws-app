import { useEffect, useRef, useState } from "react";
import { journalCaught } from "../journal";
import { WORKFLOWS_API_PATH } from "../workflows";
import { readCsrfToken } from "./csrf";
import { livePoll, PAGE_POLL_MS } from "./poll";

const WAIT_MS = 30_000;
/* Why: Status 0 means that no answer came, for example without a connection. */
export type Failure = { status: number; error: string };
export type Came<T> = { value: T } | Failure;

async function request<T>(path: string, init: RequestInit): Promise<Came<T>> {
  try {
    const response = await fetch(WORKFLOWS_API_PATH + path, { cache: "no-store", ...init });
    const body = (await response.json()) as T & { error?: string };
    if (response.ok) return { value: body };
    return { status: response.status, error: body.error ?? "Paws gave no answer." };
  } catch (caught) {
    if (!init.signal?.aborted) journalCaught(caught, "workflow-requests.request", null);
    return { status: 0, error: "Paws couldn't be reached." };
  }
}

export const sendWorkflow = <T>(method: "POST" | "PUT" | "DELETE", path: string, body?: object) =>
  request<T>(path, {
    ...{ method, signal: AbortSignal.timeout(WAIT_MS) },
    headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

export const readWorkflow = <T>(path: string, signal = AbortSignal.timeout(WAIT_MS)) =>
  request<T>(path, { signal });

/* Why: What a person typed must not vanish because one reload broke. A lost access takes the page away. */
const passes = ({ status }: Failure) => status === 0 || status >= 500;

/* Invariant: Reads again every few seconds. The last answer stays on screen until a newer one came. */
export function useLive<T>(path: string) {
  type Held = { path: string; came: Came<T>; stale?: string };
  const [held, setHeld] = useState<Held | null>(null);
  const load = useRef(() => {});
  const turn = useRef(0);
  const take = (value: T) => {
    turn.current += 1;
    setHeld({ path, came: { value } });
  };
  useEffect(() => {
    const abort = new AbortController();
    load.current = () => {
      const mine = ++turn.current;
      void readWorkflow<T>(path, abort.signal).then((came) => {
        /* Why: An answer that is older than a press would show the old state again. */
        if (abort.signal.aborted || mine !== turn.current) return;
        setHeld((before) =>
          before?.path === path && "value" in before.came && "error" in came && passes(came)
            ? { ...before, stale: came.error }
            : { path, came },
        );
      });
    };
    load.current();
    const stop = livePoll(() => load.current(), PAGE_POLL_MS);
    return () => {
      abort.abort();
      stop();
    };
  }, [path]);
  const shown = held?.path === path ? held : null;
  return { came: shown?.came, stale: shown?.stale, reload: () => load.current(), take };
}
