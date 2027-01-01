import { useId, useState } from "react";
import { journalCaught } from "../journal";
import { pluginPackagesRequest } from "./plugin-requests";
import { SettingsRow } from "./ui/design";
import { NativeSelect } from "./ui/native-select";

/* Why: A coding agent works only through a provider, so whoever installs one also picks this. */
export type AgentProviderChoice = {
  id: string;
  label: string;
  package: string;
  installed: boolean;
  /* Invariant: Null when Paws can't fetch the package itself, so only a file helps. */
  source: "npm" | "clone" | null;
};

const ready = ({ installed, source }: AgentProviderChoice) => installed || source !== null;

export const usualChoice = (choices: readonly AgentProviderChoice[] = []) =>
  choices.find(ready)?.id;

function choiceState(choice: AgentProviderChoice): string {
  if (choice.installed) return "installed";
  return ready(choice) ? "installed with it" : "install it from a file first";
}

export function ProviderPicker({
  agent,
  choices,
  picked,
  disabled,
  pick,
}: {
  agent: string;
  choices: readonly AgentProviderChoice[];
  picked: string | undefined;
  disabled: boolean;
  pick: (id: string) => void;
}) {
  const id = useId();
  return (
    <SettingsRow
      label={`Provider for ${agent}`}
      controlId={id}
      help={
        picked === undefined
          ? undefined
          : `${agent} runs its models through this provider. Its login or key is added after the installation. A paws.yaml can name another one.`
      }
      hint={
        picked === undefined &&
        `Paws can’t get any of these packages here. Install a provider from a file first, then ${agent}.`
      }
    >
      <select
        id={id}
        aria-describedby={picked === undefined ? `${id}-hint` : undefined}
        value={picked ?? ""}
        disabled={disabled}
        onChange={(event) => pick(event.currentTarget.value)}
      >
        {picked === undefined && <option value="">None available</option>}
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id} disabled={!ready(choice)}>
            {choice.label} · {choiceState(choice)}
          </option>
        ))}
      </select>
    </SettingsRow>
  );
}

export type DefaultProvider = {
  current: string | null;
  choices: { id: string; label: string }[];
};

export function AgentDefaultProvider({
  engine,
  agent,
  label,
  provider,
  saved,
}: {
  engine: string;
  agent: string;
  label: string;
  provider: DefaultProvider;
  saved: () => Promise<void>;
}) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { current, choices } = provider;
  const running = choices.find((choice) => choice.id === current);
  const save = async (next: string) => {
    setBusy(true);
    setError("");
    try {
      await pluginPackagesRequest(engine, "PUT", { agent, provider: next });
      await saved();
    } catch (caught) {
      journalCaught(caught, "agent-provider.save", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsRow
      label="Default provider"
      controlId={id}
      help={running ? `${label} works through it where a paws.yaml names no provider.` : undefined}
      hint={
        !running &&
        `${label} can’t work without a provider. Install one under Plugins, or pick one here.`
      }
    >
      <NativeSelect
        id={id}
        aria-describedby={`${id}-hint`}
        value={running?.id ?? ""}
        disabled={busy || choices.length === 0}
        onChange={(event) => void save(event.currentTarget.value)}
      >
        {!running && <option value="">Not installed</option>}
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}
          </option>
        ))}
      </NativeSelect>
      {error && <p role="alert">{error}</p>}
    </SettingsRow>
  );
}
