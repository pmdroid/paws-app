import { WORKFLOW_MACHINES, type WorkflowMachines } from "../../../core";
import { useState, type FormEvent } from "react";
import {
  type WorkflowSettingsResponse,
  type WorkflowTeam,
  type WorkflowTeamRequest,
} from "../workflows";
import { Button } from "./ui/button";
import { SettingsChoice, SettingsRow, SettingsSection } from "./ui/design";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { NoPage, Note, Stale, type Said } from "./workflow-parts";
import { sendWorkflow, useLive } from "./workflow-requests";

const MACHINES: Record<WorkflowMachines, { label: string; hint: string }> = {
  off: { label: "Off", hint: "A step that looks into the code doesn't run." },
  ask: { label: "Ask first", hint: "Somebody of the team starts each virtual machine." },
  automatic: {
    ...{ label: "Automatic", hint: "Paws starts them by itself. Each one costs money." },
  },
};
type Save = (
  method: "PUT" | "DELETE",
  path: string,
  body: object | undefined,
  done: string,
) => Promise<boolean>;
const teamPath = (name: string) => `/teams/${encodeURIComponent(name)}`;

function Pick({
  legend,
  options,
  held,
  set,
}: {
  legend: string;
  options: { id: string; label: string; hint?: string }[];
  held: string[];
  set(ids: string[]): void;
}) {
  return (
    <fieldset>
      <legend>{legend}</legend>
      {options.map(({ id, label, hint }) => (
        <SettingsChoice
          key={id}
          kind="checkbox"
          label={label}
          {...(hint ? { hint } : {})}
          checked={held.includes(id)}
          onChange={() => set(held.includes(id) ? held.filter((one) => one !== id) : [...held, id])}
        />
      ))}
      {!options.length && <p className="pp-none">There is nothing to choose yet.</p>}
    </fieldset>
  );
}

function TeamForm({
  team,
  settings,
  busy,
  save,
  close,
}: {
  team: WorkflowTeam | null;
  settings: WorkflowSettingsResponse;
  busy: boolean;
  save: Save;
  close(): void;
}) {
  const [name, setName] = useState(team?.name ?? "");
  const [held, setHeld] = useState<WorkflowTeamRequest>({
    ...{ people: team?.people ?? [], repositories: team?.repositories ?? [] },
    machines: team?.machines ?? "off",
  });
  const [sure, setSure] = useState(false);
  const [note, setNote] = useState<Said | null>(null);
  const set = (part: Partial<WorkflowTeamRequest>) => setHeld((before) => ({ ...before, ...part }));
  /* Why: Who left or what was disconnected still shows here, so an admin can take it out. */
  const gone = (ids: string[], known: string[], hint: string) =>
    ids.filter((id) => !known.includes(id)).map((id) => ({ id, label: id, hint }));
  const people = settings.people.map(({ id, name: label }) => ({ id, label }));
  const repositories = settings.repositories.map((id) => ({ id, label: id }));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const used = name.trim();
    if (!used) return setNote({ text: "Give the team a name.", bad: true });
    if (!team && settings.teams.some((one) => one.name === used))
      return setNote({ text: `There is already a team ${used}.`, bad: true });
    setNote(null);
    if (await save("PUT", teamPath(used), held, `The team ${used} is saved.`)) close();
  };
  const remove = async () => {
    if (await save("DELETE", teamPath(name), undefined, `The team ${name} is removed.`)) close();
  };
  return (
    <form
      className="settings-panel wf-form"
      aria-label={team ? `Team ${team.name}` : "New team"}
      onSubmit={(event) => void submit(event)}
    >
      {!team && (
        <div className="settings-panel-field">
          <label htmlFor="workflow-team-name">Name</label>
          <input
            id="workflow-team-name"
            maxLength={30}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <small className="ds-hint">
            Small letters, digits and hyphens. It is also the name of its folder: the files of{" "}
            <code>support</code> are in <code>.paws/workflows/support/</code>.
          </small>
        </div>
      )}
      <Pick
        legend="People who see and decide its runs"
        options={[
          ...people,
          ...gone(
            held.people,
            people.map(({ id }) => id),
            "Not an active member any more",
          ),
        ]}
        held={held.people}
        set={(ids) => set({ people: ids })}
      />
      <Pick
        legend="Repositories it may work in"
        options={[
          ...repositories,
          ...gone(held.repositories, settings.repositories, "Not connected any more"),
        ]}
        held={held.repositories}
        set={(ids) => set({ repositories: ids })}
      />
      <fieldset>
        <legend>Virtual machines for looking into the code</legend>
        {WORKFLOW_MACHINES.map((machines) => (
          <SettingsChoice
            key={machines}
            kind="radio"
            name="workflow-team-machines"
            {...MACHINES[machines]}
            checked={held.machines === machines}
            onChange={() => set({ machines })}
          />
        ))}
      </fieldset>
      <Note note={note} />
      <div className="settings-panel-actions">
        <Button type="submit" disabled={busy}>
          Save team
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={close}>
          Cancel
        </Button>
        {team && !sure && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => setSure(true)}>
            Remove team
          </Button>
        )}
        {team && sure && (
          <>
            <span>Its workflows don't start any more then.</span>
            <Button type="button" disabled={busy} onClick={() => void remove()}>
              Remove {team.name}
            </Button>
          </>
        )}
      </div>
    </form>
  );
}

const number = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function WorkflowSettings() {
  const { came, stale, reload, take } = useLive<WorkflowSettingsResponse>("/settings");
  const [open, setOpen] = useState<{ team: string | null } | null>(null);
  const [note, setNote] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  if (!came || !("value" in came)) return <NoPage failure={came} retry={reload} />;
  const settings = came.value;
  const { repository, repositories, teams } = settings;
  const save: Save = async (method, path, body, done) => {
    setBusy(true);
    setNote(null);
    const answer = await sendWorkflow<WorkflowSettingsResponse>(method, path, body);
    setBusy(false);
    if ("value" in answer) take(answer.value);
    setNote("value" in answer ? { text: done, bad: false } : { text: answer.error, bad: true });
    return "value" in answer;
  };
  const choices =
    repository && !repositories.includes(repository) ? [repository, ...repositories] : repositories;
  const close = () => setOpen(null);
  return (
    <div className="wf-settings" aria-busy={busy}>
      <Stale text={stale} />
      <Note note={note} />
      <SettingsSection>Workflow files</SettingsSection>
      <SettingsRow
        label="Repository"
        controlId="workflow-source"
        hint="Paws reads the files in .paws/workflows/ on its main branch. Whoever can change them decides what Paws does by itself."
      >
        <NativeSelect
          id="workflow-source"
          disabled={busy}
          value={repository ?? ""}
          onChange={(event) => {
            const chosen = event.target.value || null;
            void save(
              ...(["PUT", "/source", { repository: chosen }] as const),
              chosen ? `Paws reads the files from ${chosen} now.` : "Paws reads no files now.",
            );
          }}
        >
          <NativeSelectOption value="">None</NativeSelectOption>
          {choices.map((one) => (
            <NativeSelectOption key={one} value={one}>
              {one}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </SettingsRow>
      {!repositories.length && (
        <p className="pp-none">No repository is connected yet. Connect one first.</p>
      )}
      <SettingsSection>Teams</SettingsSection>
      {!teams.length && (
        <p className="pp-none">
          A team has its own folder with files, its own people and its own repositories. A file
          directly in .paws/workflows/ is for issues, whichever team they belong to.
        </p>
      )}
      {teams.map((team) =>
        open?.team === team.name ? (
          <TeamForm key={team.name} {...{ team, settings, busy, save, close }} />
        ) : (
          <SettingsRow
            key={team.name}
            label={team.name}
            hint={[
              number(team.people.length, "person", "people"),
              number(team.repositories.length, "repository", "repositories"),
              `virtual machines: ${MACHINES[team.machines].label.toLowerCase()}${team.machinesBy ? ` (set by ${team.machinesBy})` : ""}`,
            ].join(" · ")}
          >
            <Button
              type="button"
              variant="outline"
              aria-label={`Change ${team.name}`}
              onClick={() => setOpen({ team: team.name })}
            >
              Change
            </Button>
          </SettingsRow>
        ),
      )}
      {open?.team === null ? (
        <TeamForm team={null} {...{ settings, busy, save, close }} />
      ) : (
        <Button type="button" variant="outline" onClick={() => setOpen({ team: null })}>
          Add a team
        </Button>
      )}
    </div>
  );
}
