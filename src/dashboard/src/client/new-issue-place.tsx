import { useEffect, useId, useState } from "react";
import { journalCaught } from "../journal";
import { newIssuePlaceRequest } from "./plugin-requests";
import { SettingsRow } from "./ui/design";
import { NativeSelect } from "./ui/native-select";

type Place = { id: string; name: string };
type Offered = {
  source: string;
  label: string;
  connection: string;
  revision: number;
  chosen: Place | null;
  elsewhere: string | null;
  places: Place[];
};

const words = (caught: unknown) => (caught instanceof Error ? caught.message : "Try again.");

/* Invariant: `revision` changes whenever the page reads the plugin again, so the places follow a new connection. */
export function NewIssuePlace({
  engine,
  source,
  revision,
  saved,
}: {
  engine: string;
  source: string;
  revision: unknown;
  saved: () => Promise<void>;
}) {
  const id = useId();
  const [offered, setOffered] = useState<Offered | null>(null);
  const [busy, setBusy] = useState(false);
  const [unread, setUnread] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    newIssuePlaceRequest(engine, "GET", undefined, `?source=${encodeURIComponent(source)}`)
      .then((next: Offered | null) => {
        if (!active) return;
        setOffered(next?.places ? next : null);
        setUnread("");
      })
      .catch((caught) => {
        journalCaught(caught, "new-issue-place.read", null);
        if (active) setUnread(words(caught));
      });
    return () => {
      active = false;
    };
  }, [engine, source, revision]);
  const save = async ({ connection, revision: expectedRevision }: Offered, place: string) => {
    setBusy(true);
    setError("");
    try {
      const placeId = place || null;
      await newIssuePlaceRequest(engine, "PUT", { source, connection, placeId, expectedRevision });
    } catch (caught) {
      journalCaught(caught, "new-issue-place.save", null);
      setError(words(caught));
    }
    await saved();
    setBusy(false);
  };
  const problem = error || unread;
  if (!offered && !problem) return null;
  const { chosen, elsewhere, places = [] } = offered ?? {};
  const gone = chosen && !places.some((place) => place.id === chosen.id) ? chosen : null;
  return (
    <SettingsRow
      label="Place for new issues"
      controlId={id}
      help="Where the issue of new work goes that has none yet. The workspace has one such place. A repository that belongs to exactly one team of this tracker uses that team."
      hint={
        elsewhere &&
        `New issues go to ${elsewhere} now. A place that you choose here replaces that.`
      }
    >
      {offered && (
        <NativeSelect
          id={id}
          aria-describedby={elsewhere ? `${id}-hint` : undefined}
          value={chosen?.id ?? ""}
          disabled={busy}
          onChange={(event) => void save(offered, event.currentTarget.value)}
        >
          <option value="">{elsewhere ? "Not in this tracker" : "Not chosen"}</option>
          {gone && (
            <option value={gone.id} disabled>
              {gone.name} · gone
            </option>
          )}
          {places.map((place) => (
            <option key={place.id} value={place.id}>
              {place.name}
            </option>
          ))}
        </NativeSelect>
      )}
      {problem && <p role="alert">{problem}</p>}
    </SettingsRow>
  );
}
