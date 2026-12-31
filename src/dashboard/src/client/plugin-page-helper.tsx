import { useEffect, useRef, useState } from "react";
import type { PluginPageRow, PluginRowResponse } from "../plugin-pages";
import { readCsrfToken } from "./csrf";
import { pluginPageRequest } from "./plugin-page-requests";
import { Button } from "./ui/button";

const LOOK_AGAIN_MS = 4_000;
const WAIT_MS = 30_000;

/* Why: A helper runs for up to three minutes in the background, so the details follow it until it ends. */
export function RowHelper({
  plugin,
  row,
  reload,
}: {
  plugin: string;
  row: PluginPageRow;
  reload(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = row.helper?.state === "running";
  const latest = useRef(reload);
  latest.current = reload;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => latest.current(), LOOK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [running]);
  if (!row.helper) return null;

  const again = async () => {
    setBusy(true);
    setProblem(null);
    const answer = await pluginPageRequest<PluginRowResponse>(
      `/${encodeURIComponent(plugin)}/rows/${row.id}/helper`,
      {
        method: "POST",
        headers: { "x-paws-csrf": readCsrfToken(document) },
        signal: AbortSignal.timeout(WAIT_MS),
      },
    );
    setBusy(false);
    if (!("value" in answer)) setProblem(answer.error);
    latest.current();
  };
  return (
    <div className="pp-buttons">
      <p className="pp-note" role="status">
        {row.helper.message}
      </p>
      {!running && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void again()}
        >
          Try again
        </Button>
      )}
      {problem && (
        <p className="pp-note" role="alert" data-bad="">
          {problem}
        </p>
      )}
    </div>
  );
}
