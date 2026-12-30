import { appRegistration } from "./github-url";
import { useState } from "react";
import { Button } from "./ui/button";
import { trackerRegistration } from "../../../onboarding/registration";

function Links({
  registration,
  label,
}: {
  registration: { url: string; instructions: string };
  label: string;
}) {
  const [note, set] = useState("");
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      set("Copied.");
    } catch {
      set(value);
    }
  };
  return (
    <div className="guide-links">
      <a href={registration.url} target="_blank" rel="noopener noreferrer">
        {label} ↗
      </a>
      <Button variant="outline" size="compact" onClick={() => void copy(registration.url)}>
        Copy registration link
      </Button>
      <Button variant="outline" size="compact" onClick={() => void copy(registration.instructions)}>
        Copy agent instructions
      </Button>
      {note && <p role="status">{note}</p>}
    </div>
  );
}

export function AppLinks({
  data,
  local,
  label,
}: {
  data: Parameters<typeof appRegistration>[1];
  local: boolean;
  label: string;
}) {
  const [org, set] = useState("");
  const registration = appRegistration(window.location.origin, data, local, org.trim());
  return (
    <>
      <label>
        Organization (leave blank for a personal account)
        <input
          value={org}
          autoComplete="off"
          maxLength={39}
          onChange={(e) => set(e.currentTarget.value)}
        />
      </label>
      {registration ? (
        <Links label={label} registration={registration} />
      ) : (
        <p role="alert">Enter the organization login.</p>
      )}
    </>
  );
}

export function TrackerLinks({
  base,
  callback,
  webhook,
  label,
}: {
  base: string;
  callback: string;
  webhook: string | null;
  label: string;
}) {
  const registration = trackerRegistration(base, callback, webhook);
  return registration ? (
    <>
      <Links label={label} registration={registration} />
      <p className="ds-hint whitespace-pre-line">{registration.grants}</p>
    </>
  ) : null;
}
