import { useEffect, useState } from "react";
import { ArrowRight, Check, Info } from "lucide-react";
import { pluginHref, routeHref } from "./route";
import { readCsrfToken } from "./csrf";
import { journalCaught } from "../journal";
import type { ViewStatus } from "./issue-tracker";
import { NativeSelect } from "./ui/native-select";
import { ProjectRepositories } from "./repositories-page";
import { SaveBar, SettingsRow as Row } from "./ui/design";
import { Button } from "./ui/button";

const choices = [
  [
    "flow",
    "When the whole flow is over",
    "Stays open until the merge and every step behind it are done, also while a failed step waits for Retry.",
  ],
  [
    "pull_request",
    "When the pull request opens",
    "Finishes as soon as there is a pull request to look at.",
  ],
  ["ci_green", "When CI is green", "Finishes once the checks of the pull request pass."],
  [
    "settled",
    "When CI is green and quiet",
    "Finishes once the checks pass and nobody has commented for a while.",
  ],
] as const;
type When = (typeof choices)[number][0];
type Timing = { sessionDone: When; sessionQuietMinutes?: number };
type Override = { timing: Timing | null; runningLimit: number | null };
type Project = {
  id: string;
  name: string;
  lead: string | null;
  teams: string[];
  repositories: string[];
  override: Override;
};
type Model = {
  tracker: string;
  trackerLabel: string;
  revision: number;
  ceiling: number | null;
  defaults: Timing;
  projects: Project[];
};
type Props = {
  id: string | null;
  select: (id: string) => void;
  summary: (status: ViewStatus | null) => void;
};

async function request(signal: AbortSignal, edit?: object) {
  const response = await fetch("/api/settings/plugins/projects", {
    signal,
    cache: "no-store",
    ...(edit
      ? {
          method: "PUT",
          headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
          body: JSON.stringify(edit),
        }
      : {}),
  });
  const data = (await response.json()) as Model & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "Could not read projects.");
  return data;
}
const defaults = { timing: null, runningLimit: null };
const choiceOf = (timing: Timing) => choices.find(([key]) => key === timing.sessionDone);
function inherit(timing: Timing) {
  return (
    choiceOf(timing)?.[1] +
    (timing.sessionDone === "settled" ? " · " + timing.sessionQuietMinutes + " min" : "")
  );
}
export function ProjectControls({ id, select, summary }: Props) {
  const [model, show] = useState<Model>();
  const [draft, change] = useState<Override | null>(null);
  const [ceiling, setCeiling] = useState<number | null | undefined>();
  const [error, fail] = useState("");
  const [attempt, reload] = useState(0);
  const [busy, saving] = useState(false);
  const [controller] = useState(() => new AbortController());
  const project = id ? model?.projects.find((p) => p.id === id) : model?.projects[0];
  const saved = project?.override ?? defaults;
  const value = draft ?? saved;
  const modified =
    value.runningLimit !== saved.runningLimit ||
    value.timing?.sessionDone !== saved.timing?.sessionDone ||
    value.timing?.sessionQuietMinutes !== saved.timing?.sessionQuietMinutes;
  const workspace = ceiling !== undefined && ceiling !== model?.ceiling;
  const dirty = modified || workspace;
  const overrides = !!value.timing || value.runningLimit !== null;
  useEffect(() => () => controller.abort(), [controller]);
  useEffect(() => {
    const abort = new AbortController();
    void request(abort.signal)
      .then((data) => {
        if (abort.signal.aborted) return;
        show(data);
        fail("");
        change(null);
        setCeiling(undefined);
      })
      .catch((e: unknown) => {
        if (abort.signal.aborted) return;
        journalCaught(e, "projects.load", null);
        fail(e instanceof Error ? e.message : "Could not load projects.");
      });
    return () => abort.abort();
  }, [attempt]);
  useEffect(() => {
    change(null);
    setCeiling(undefined);
  }, [id]);
  useEffect(() => {
    if (error) summary({ tone: "warn", label: "Needs attention" });
    else if (model)
      summary({
        tone: dirty ? "warn" : overrides ? "accent" : "mute",
        label: dirty ? "Unsaved changes" : overrides ? "Project overrides" : "Using defaults",
        detail: overrides
          ? (value.runningLimit ?? model.ceiling)
            ? String(value.runningLimit ?? model.ceiling) + " at once"
            : "No limit"
          : "Inherits workspace settings",
      });
    return () => summary(null);
  }, [model, project, dirty, error, summary, overrides, value.runningLimit]);
  async function save() {
    if (!model || busy || !dirty) return;
    saving(true);
    fail("");
    try {
      const next = await request(controller.signal, {
        revision: model.revision,
        ...(workspace ? { ceiling } : { projectId: project?.id, override: value }),
      });
      show(next);
      change(null);
      setCeiling(undefined);
    } catch (e) {
      if (!controller.signal.aborted) {
        journalCaught(e, "projects.save", null);
        fail(e instanceof Error ? e.message : "Could not save changes.");
      }
    } finally {
      saving(false);
    }
  }
  const max = model?.ceiling ?? 1000;
  const timing = value.timing;
  const retry = (
    <div role="alert">
      {error}{" "}
      <Button type="button" onClick={() => reload(attempt + 1)}>
        Reload settings
      </Button>
    </div>
  );
  if (!model) return error ? retry : <p>Loading projects…</p>;
  return (
    <div className="project-controls" data-design-primitive="">
      <h1 className="sr-only">Projects</h1>
      <div className="settings-head">
        <div className="head-buttons">
          <NativeSelect
            aria-label="Switch project"
            disabled={dirty || busy || !model.projects.length}
            value={project?.id ?? ""}
            onChange={(e) => select(e.target.value)}
          >
            {!project && <option value="">Choose a project</option>}
            {model.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      <div className="ws-layout">
        <form
          className="settings-body"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {project ? (
            <fieldset disabled={workspace || busy}>
              <h2 className="ds-settings-section">{model.trackerLabel} updates</h2>
              <Row
                label={"Finish the " + model.trackerLabel + " session"}
                hint={"Workspace default · " + inherit(model.defaults)}
                help={choiceOf(timing ?? model.defaults)?.[2]}
              >
                <NativeSelect
                  aria-label="Session timing"
                  value={timing?.sessionDone ?? ""}
                  onChange={(e) => {
                    const when = e.target.value as When | "";
                    change({
                      ...value,
                      timing: !when
                        ? null
                        : when === "settled"
                          ? {
                              sessionDone: when,
                              sessionQuietMinutes: model.defaults.sessionQuietMinutes ?? 10,
                            }
                          : { sessionDone: when },
                    });
                  }}
                >
                  <option value="">Use workspace default</option>
                  {choices.map(([key, label]) => (
                    <option value={key} key={key}>
                      {label}
                    </option>
                  ))}
                </NativeSelect>
              </Row>
              {timing?.sessionDone === "settled" && (
                <Row
                  label="Quiet period"
                  help="Wait for a quiet pull request after CI turns green. Use 1 to 120 minutes."
                >
                  <div className="settings-number">
                    <input
                      aria-label="Quiet period"
                      type="number"
                      min={1}
                      max={120}
                      required
                      value={timing.sessionQuietMinutes ?? ""}
                      onChange={(e) =>
                        change({
                          ...value,
                          timing: { ...timing, sessionQuietMinutes: e.target.valueAsNumber },
                        })
                      }
                    />
                    <span className="settings-unit">minutes</span>
                  </div>
                </Row>
              )}
              <h2 className="ds-settings-section">Capacity</h2>
              <Row
                label="Running issues"
                hint={model.ceiling ? "Workspace maximum · " + max : "No workspace maximum"}
                help="This limit covers everyone and every repository in the project. Leave it empty to inherit the workspace maximum."
              >
                <div className="settings-number">
                  <input
                    aria-label="Running issues"
                    type="number"
                    min={1}
                    max={max}
                    placeholder="Inherit"
                    value={value.runningLimit ?? ""}
                    onChange={(e) =>
                      change({
                        ...value,
                        runningLimit: e.target.value ? e.target.valueAsNumber : null,
                      })
                    }
                  />
                  <span className="settings-unit">at once</span>
                </div>
              </Row>
              <div className="project-note">
                <Info size={16} />
                <div>The per-person limit still applies independently.</div>
              </div>
              <Row label="Workspace defaults">
                <Button
                  type="button"
                  variant="neutral"
                  disabled={!overrides}
                  onClick={() => change(defaults)}
                >
                  Clear overrides
                </Button>
              </Row>
              <h2 className="ds-settings-section">Repositories used by this project</h2>
              {project.repositories.length ? (
                <ProjectRepositories repositories={project.repositories} />
              ) : (
                <p className="ds-hint">No repositories mapped.</p>
              )}
            </fieldset>
          ) : (
            <p role="status">
              {id ? "Choose an available project." : "No projects have been synced yet."}
            </p>
          )}
          {window.location.hash === "#project-ceiling" && (
            <details
              className="info-fold"
              id="project-ceiling"
              open={window.location.hash === "#project-ceiling"}
            >
              <summary>Workspace project ceiling</summary>
              <Row
                label="Maximum per project"
                help="Leave empty for no workspace maximum. Each project can set a lower limit."
              >
                <div className="settings-number">
                  <input
                    aria-label="Maximum per project"
                    type="number"
                    min={1}
                    max={1000}
                    disabled={modified || busy}
                    value={(ceiling === undefined ? model.ceiling : ceiling) ?? ""}
                    onChange={(e) => setCeiling(e.target.value ? e.target.valueAsNumber : null)}
                  />
                  <span className="settings-unit">at once</span>
                </div>
              </Row>
            </details>
          )}
          {error && retry}
          <div id="workspace-save">
            <SaveBar data-save-bar="">
              <div className="settings-save-feedback" role="status">
                {dirty ? <span className="ws-dirty" /> : <Check size={15} />}
                <span>{dirty ? "Unsaved changes" : "All changes saved"}</span>
              </div>
              {dirty && (
                <Button
                  type="button"
                  variant="neutral"
                  disabled={busy}
                  onClick={() => {
                    fail("");
                    change(null);
                    setCeiling(undefined);
                  }}
                >
                  Discard
                </Button>
              )}
              <Button type="submit" disabled={busy || !dirty}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
            </SaveBar>
          </div>
        </form>
        <aside>
          {project && (
            <section>
              <h2>Project details</h2>
              <dl className="ws-facts">
                {[
                  ["Team", project.teams.join(", ") || "Unassigned"],
                  ["Lead", project.lead ?? "Unassigned"],
                  ["Session timing", timing ? "Project override" : "Inherited"],
                  ["Running limit", value.runningLimit ?? model.ceiling ?? "No limit"],
                ].map(([label, fact]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{fact}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          <section>
            <h2>Related</h2>
            <a className="ws-link" href={pluginHref(model.tracker)}>
              {model.trackerLabel} defaults <ArrowRight size={14} />
            </a>
            <a className="ws-link" href={routeHref({ view: "workspace", page: "limits" })}>
              Queue &amp; approvals <ArrowRight size={14} />
            </a>
            <a className="ws-link" href={routeHref({ view: "repositories", id: null })}>
              All repositories <ArrowRight size={14} />
            </a>
            <a className="ws-link" href={routeHref({ view: "projects", id: null }) + "?view=setup"}>
              Add a project <ArrowRight size={14} />
            </a>
          </section>
        </aside>
      </div>
    </div>
  );
}
