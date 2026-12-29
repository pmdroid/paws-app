import { useState } from "react";
import { journalCaught } from "../journal";
import { SettingsRow, SettingsSection } from "./ui/design";
import { Button } from "./ui/button";

export type SecretSlot = {
  id: string;
  label: string;
  help?: string;
  input?: "line" | "text" | "file";
  version: number;
};
const LINE_LENGTH = 8192;
const TEXT_LENGTH = 65_536;

/* Invariant: What the server saves. A key of several lines stays as it was pasted or read from its file. */
export function typedSecrets(slots: readonly SecretSlot[], typed: Record<string, string>) {
  return Object.fromEntries(
    slots.flatMap(({ id, input = "line" }) => {
      const text = input === "line" ? typed[id]?.trim() : typed[id];
      return text?.trim() ? [[id, text]] : [];
    }),
  );
}

/* Security: A file is read here and kept in memory only. The page shows its name, never what is in it. */
function SecretFile({
  slot,
  disabled,
  type,
}: {
  slot: SecretSlot;
  disabled: boolean;
  type: (value: string) => void;
}) {
  const [error, setError] = useState("");
  const read = async (file: File | undefined) => {
    type("");
    setError("");
    if (!file) return;
    try {
      if (file.size > TEXT_LENGTH) return setError("This file is too large to be a key.");
      const text = await file.text();
      if (text.trim()) type(text);
      else setError("This file is empty.");
    } catch (caught) {
      journalCaught(caught, "plugin-secrets.file", null);
      setError("Paws couldn’t read this file. Choose it again.");
    }
  };
  return (
    <>
      <input
        type="file"
        aria-label={slot.label}
        disabled={disabled}
        onChange={(event) => void read(event.currentTarget.files?.[0])}
      />
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function SecretInput({
  slot,
  value,
  disabled,
  type,
}: {
  slot: SecretSlot;
  value: string;
  disabled: boolean;
  type: (value: string) => void;
}) {
  if (slot.input === "file") return <SecretFile slot={slot} disabled={disabled} type={type} />;
  if (slot.input === "text")
    return (
      <textarea
        aria-label={slot.label}
        rows={5}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
        disabled={disabled}
        value={value}
        onChange={(event) => type(event.currentTarget.value)}
      />
    );
  return (
    <input
      type="password"
      aria-label={slot.label}
      maxLength={LINE_LENGTH}
      autoComplete="new-password"
      disabled={disabled}
      value={value}
      onChange={(event) => type(event.currentTarget.value)}
    />
  );
}

export function PluginSecrets({
  withSettings,
  bindings,
  admin,
  busy,
  typed,
  type,
  save,
  removeLabel,
}: {
  /* Why: These are saved together with the settings, because the plugin checks them together. */
  withSettings: readonly { id: string; label: string; help?: string }[];
  bindings: readonly SecretSlot[];
  admin: boolean;
  busy: boolean;
  typed: Record<string, string>;
  type: (slot: string, value: string) => void;
  save: (slot: string, version: number, secret?: string) => void;
  removeLabel: string;
}) {
  if (!withSettings.length && !bindings.length) return null;
  const ready = typedSecrets(bindings, typed);
  return (
    <section aria-label="Secrets">
      <SettingsSection>Secrets</SettingsSection>
      {withSettings.map((slot) => (
        <SettingsRow
          key={slot.id}
          label={slot.label}
          hint={[slot.help, "Leave blank to keep the current one."].filter(Boolean).join(" ")}
        >
          <input
            type="password"
            aria-label={slot.label}
            autoComplete="new-password"
            spellCheck={false}
            maxLength={LINE_LENGTH}
            disabled={busy}
            value={typed[slot.id] ?? ""}
            onChange={(e) => type(slot.id, e.target.value)}
          />
        </SettingsRow>
      ))}
      {bindings.map((slot) => (
        <SettingsRow
          key={slot.id}
          label={slot.label}
          hint={[
            slot.help,
            slot.version ? "Saved. Paws never shows a saved secret again." : "Not saved yet.",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {admin && (
            <form
              className="settings-panel"
              aria-label={`Secret: ${slot.label}`}
              onSubmit={(event) => {
                event.preventDefault();
                if (ready[slot.id]) save(slot.id, slot.version, ready[slot.id]);
              }}
            >
              <SecretInput
                // Why: A browser clears a file field only with a new field, so each save starts one.
                key={slot.version}
                slot={slot}
                value={typed[slot.id] ?? ""}
                disabled={busy}
                type={(value) => type(slot.id, value)}
              />
              <div className="settings-panel-actions">
                <Button
                  type="submit"
                  variant="outline"
                  size="compact"
                  disabled={busy || !ready[slot.id]}
                >
                  {slot.version ? "Replace" : "Save"}
                </Button>
                {slot.version > 0 && (
                  <Button
                    variant="outline"
                    size="compact"
                    disabled={busy}
                    onClick={() => save(slot.id, slot.version)}
                  >
                    {removeLabel}
                  </Button>
                )}
              </div>
            </form>
          )}
        </SettingsRow>
      ))}
    </section>
  );
}
