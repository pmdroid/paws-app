import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { routeHref } from "./route";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/native-select";

type Page = {
  source: string;
  label: string;
  installId: string;
  connectedAt: number;
  revision: number;
  next: string | null;
  projects: { id: string; name: string; repository: string | null }[];
};
type Query = { source?: string; cursor: string | null };
const path = "/api/work/project-routes";

export function ProjectRoutes({ repository }: { repository: string }) {
  const [page, set] = useState<Page | null>();
  const [query, go] = useState<Query>({ cursor: null });
  const [history, remember] = useState<Query[]>([]);
  const [selected, choose] = useState("");
  const [error, fail] = useState("");
  const [saving, save] = useState(false);
  const [notice, announce] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (query.source) params.set("source", query.source);
    if (query.cursor) params.set("cursor", query.cursor);
    const url = path + (params.size ? "?" + params : "");
    set(undefined);
    fail("");
    choose("");
    void fetch(url, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(18000)]),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Tracker unavailable.");
        const result = (await response.json()) as Page | null;
        if (result !== null && !Array.isArray(result?.projects)) {
          throw new Error("Invalid tracker project list.");
        }
        if (!controller.signal.aborted) set(result);
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        journalCaught(caught, "projects.routing.read", null);
        fail("Couldn’t load tracker projects. Check the connection and try again.");
      });
    return () => controller.abort();
  }, [query, repository]);
  const project = page?.projects.find(({ id }) => id === selected);
  const assigned = project?.repository === repository;
  async function submit() {
    if (!page || !project || saving) return;
    save(true);
    fail("");
    announce("");
    const { installId, connectedAt, revision, source } = page;
    try {
      const response = await fetch(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        signal: AbortSignal.timeout(18000),
        body: JSON.stringify({
          installId,
          connectedAt,
          source,
          repository,
          expectedRevision: revision,
          projectId: project.id,
          cursor: query.cursor,
          enabled: !assigned,
        }),
      });
      const result = (await response.json()) as { error?: string; revision: number };
      if (!response.ok) {
        fail(result.error ?? "The route wasn’t saved. Refresh the project list.");
        return;
      }
      set({
        ...page,
        revision: result.revision,
        projects: page.projects.map((item) =>
          item.id === project.id ? { ...item, repository: assigned ? null : repository } : item,
        ),
      });
      announce(
        assigned ? "Route removed." : "Project linked. New delegations will use this target.",
      );
    } catch (caught) {
      journalCaught(caught, "projects.routing.save", null);
      fail("Could not confirm this change. Refresh before trying again.");
    } finally {
      save(false);
    }
  }
  return (
    <section className="grid gap-3" aria-label="Project routing">
      {error && (
        <p role="alert">
          {error}{" "}
          <Button variant="outline" onClick={() => go({ ...query })}>
            Refresh projects
          </Button>
        </p>
      )}
      {page === undefined && !error && <p role="status">Looking for connected tracker projects…</p>}
      {page === null && (
        <p>
          To route issues from a tracker, connect it in{" "}
          <a href={routeHref({ view: "workspace", page: "plugins" })}>Plugin settings</a>.
        </p>
      )}
      {page && (
        <>
          <label className="grid gap-2">
            Route {page.label} issues from
            <NativeSelect
              value={selected}
              disabled={saving}
              onChange={(e) => {
                choose(e.currentTarget.value);
                announce("");
              }}
            >
              <option value="">Choose a {page.label} project</option>
              {page.projects.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name}
                  {item.repository === repository
                    ? " · Linked here"
                    : item.repository
                      ? " · Linked elsewhere"
                      : ""}
                </option>
              ))}
            </NativeSelect>
          </label>
          {!page.projects.length && <p>No accessible projects on this page.</p>}
          {(page.next || history.length > 0) && (
            <div className="flex gap-2">
              <Button
                variant="outline"
                disabled={saving || !history.length}
                onClick={() => {
                  go(history.at(-1)!);
                  remember(history.slice(0, -1));
                  announce("");
                }}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                disabled={saving || !page.next}
                onClick={() => {
                  remember([...history, query]);
                  go({ source: page.source, cursor: page.next });
                  announce("");
                }}
              >
                Next
              </Button>
            </div>
          )}
          {project && (
            <>
              <p>
                {assigned
                  ? "Removing this link lets people choose a repository for future issues."
                  : project.repository
                    ? "Moving the route will replace the old target for future delegations."
                    : "Future delegations will use this target if the person has access."}
              </p>
              <div>
                <Button
                  disabled={saving || !!error}
                  variant={assigned ? "outline" : "default"}
                  onClick={() => void submit()}
                >
                  {saving
                    ? "Saving…"
                    : assigned
                      ? "Remove link"
                      : project.repository
                        ? "Move route here"
                        : "Link project"}
                </Button>
              </div>
            </>
          )}
          {notice && <p role="status">{notice}</p>}
        </>
      )}
    </section>
  );
}
