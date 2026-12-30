import { useEffect, useState } from "react";
import { journalCaught } from "../journal";
import { OwnValuesForm, type RepositoryPart } from "./plugin-own-values";
import { pluginSettingsRequest } from "./plugin-requests";
import { pluginHref, routeHref } from "./route";

type Entry = { id: string; label: string; repository?: RepositoryPart };

export function ProjectIntake({ repository }: { repository: string }) {
  const [entries, set] = useState<Entry[]>();
  const [failed, fail] = useState(false);
  const load = async () => {
    const { entries: rows } = (await pluginSettingsRequest("", "GET")) as { entries: Entry[] };
    set(
      rows.filter(
        (entry) =>
          entry.id.startsWith("issue-provider:") &&
          entry.repository?.rows.some((row) => row.repository === repository),
      ),
    );
  };
  useEffect(() => {
    void load().catch((error) => {
      journalCaught(error, "projects.intake", null);
      fail(true);
    });
  }, [repository]);
  if (failed) return <p role="alert">Couldn’t read issue intake settings. Reopen to retry.</p>;
  if (!entries) return <p role="status">Reading project settings…</p>;
  if (!entries.length)
    return (
      <p>
        Use the dashboard for work or configure a tracker in{" "}
        <a href={routeHref({ view: "workspace", page: "plugins" })}>Plugin settings</a>.
      </p>
    );
  return (
    <>
      {entries.map(({ id, label, repository: part }) => {
        const own = part?.rows.find((row) => row.repository === repository);
        if (!part || !own) return null;
        const labelValue = own.values["startLabel"] ?? part.defaults["startLabel"];
        return (
          <section aria-label={label} key={id}>
            <h3>{label}</h3>
            <p>
              Enable only after confirming signed webhook delivery. Restart Paws to activate
              changes.
            </p>
            {typeof labelValue === "string" && (
              <p>
                Start label · <code>{labelValue}</code>
              </p>
            )}
            {own.checkAgain && (
              <a href={pluginHref(id)}>Check repository access in plugin settings</a>
            )}
            {own.note && <p role="status">{own.note}</p>}
            <OwnValuesForm
              engine=""
              pluginId={id}
              part={part}
              repository={repository}
              own={own}
              reload={load}
              onSaved={(next) =>
                set(
                  entries.map((entry) =>
                    entry.id === id
                      ? {
                          ...entry,
                          repository: {
                            ...part,
                            rows: part.rows.map((row) =>
                              row.repository === repository ? { ...next, repository } : row,
                            ),
                          },
                        }
                      : entry,
                  ),
                )
              }
            />
          </section>
        );
      })}
    </>
  );
}
