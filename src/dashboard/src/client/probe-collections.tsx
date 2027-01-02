import { useState } from "react";
import { readCsrfToken } from "./csrf";
import { routeHref } from "./route";
import { SettingsRow, SettingsSection } from "./ui/design";
import { Button } from "./ui/button";
import { journalCaught } from "../journal";

type Collection = {
  id: string;
  revision: number;
  main: string;
  collectedAt?: number;
  included?: number;
  omitted: number;
  itemId?: string;
  kept?: string[];
  candidates: {
    id: string;
    summary: string;
    decidable: boolean;
    sources: { url: string; quote: string; source: string }[];
  }[];
};
type Choice = { id: string; label: string };
export function ProbeCollections({ engine, choices }: { engine: string; choices: Choice[] }) {
  const [repository, select] = useState("");
  const [saved, show] = useState<Collection>();
  const [keep, choose] = useState<string[]>([]);
  const [busy, wait] = useState(false);
  const [status, setStatus] = useState("");
  const [waitsAt, showWait] = useState<string>();
  const [collecting, collect] = useState(false);
  async function request(action: "read" | "collect" | "keep", id = repository) {
    wait(true);
    setStatus("Loading…");
    try {
      const response = await fetch(new URL("/api/settings/probes/collect", engine), {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({
          repository: id,
          action,
          ...(action === "keep" ? { keep, id: saved?.id, revision: saved?.revision } : {}),
        }),
      });
      const data = await response.json();
      collect(response.status === 202);
      setStatus(data.error ?? data.message);
      showWait(data.waitsAt);
      show(response.ok ? data.collection : undefined);
      choose(response.ok ? (data.collection?.kept ?? []) : []);
    } catch (error) {
      journalCaught(error, "probe-collections.request", null);
      show(undefined);
      setStatus("Could not load saved rules. Refresh to try again.");
    } finally {
      wait(false);
    }
  }
  return (
    <>
      <SettingsSection>Closeout rules</SettingsSection>
      <SettingsRow
        label="Repository"
        hint="Collect uses the workspace helper. Only Keep starts a coding task."
      >
        {choices.length ? (
          <div className="settings-stack">
            <select
              aria-label="Rules repository"
              value={repository}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value;
                select(next);
                show(undefined);
                choose([]);
                collect(false);
                setStatus("");
                if (next) void request("read", next);
              }}
            >
              <option value="">Choose a repository</option>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <div className="settings-panel-actions">
              <Button
                size="compact"
                disabled={busy || collecting || !repository}
                onClick={() => void request("collect")}
              >
                Collect
              </Button>
              <Button
                size="compact"
                variant="outline"
                disabled={busy || !repository}
                onClick={() => void request("read")}
              >
                Refresh
              </Button>
            </div>
            <small role="status">
              {status} {waitsAt && <a href={waitsAt}>Open</a>}
            </small>
          </div>
        ) : (
          <p>Connect a repository or add a local folder first.</p>
        )}
      </SettingsRow>
      {saved && (
        <SettingsRow
          label="Saved rules"
          hint={`Commit ${saved.main.slice(0, 12)} · ${saved.collectedAt ? new Date(saved.collectedAt).toLocaleString() : "Earlier collection"}`}
        >
          <div className="settings-stack min-w-0 wrap-anywhere">
            <p className="ds-hint">
              {saved.included === undefined
                ? "Included count unavailable"
                : `${saved.included} sources included`}{" "}
              · {saved.omitted} omitted
            </p>
            {saved.candidates.map((rule) => (
              <div key={rule.id}>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={keep.includes(rule.id)}
                    disabled={!!saved.itemId || !rule.decidable || busy}
                    onChange={(e) =>
                      choose(
                        e.target.checked ? [...keep, rule.id] : keep.filter((k) => k !== rule.id),
                      )
                    }
                  />
                  {rule.summary}
                </label>
                <details>
                  <summary>Sources ({rule.sources.length})</summary>
                  {rule.sources.map((s, i) => (
                    <p key={i} className="ds-hint">
                      {s.source} · {s.url}
                      <br />
                      {s.quote}
                    </p>
                  ))}
                </details>
              </div>
            ))}
            {saved.itemId ? (
              <a href={routeHref({ view: "issues", id: saved.itemId })}>Work item {saved.itemId}</a>
            ) : (
              saved.candidates.length > 0 && (
                <div>
                  <Button disabled={busy || !keep.length} onClick={() => void request("keep")}>
                    Keep selected rules
                  </Button>
                </div>
              )
            )}
          </div>
        </SettingsRow>
      )}
    </>
  );
}
