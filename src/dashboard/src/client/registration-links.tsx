import { appRegistration } from "./github-url";
import { useState } from "react";
import { Button } from "./ui/button";
import { trackerRegistration } from "../../../onboarding/registration";

function useCopyFeedback(url: string) {
  const [feedback, set] = useState({ url, text: "" });
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      set({ url, text: "Copied." });
    } catch {
      set({ url, text: value });
    }
  };
  return { note: feedback.url === url ? feedback.text : "", copy };
}

function Links({
  registration,
  label,
}: {
  registration: { url: string; instructions: string };
  label: string;
}) {
  const { note, copy } = useCopyFeedback(registration.url);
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

export function SetupLinks({
  registration,
  label,
  manage,
  hint,
}: {
  registration: { url: string; instructions: string };
  label: string;
  manage: string;
  hint: string;
}) {
  const { note, copy } = useCopyFeedback(registration.url);
  return (
    <>
      <div className="setup-registration">
        <a href={registration.url} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
        <button type="button" onClick={() => void copy(registration.url)}>
          Copy registration link
        </button>
        <button type="button" onClick={() => void copy(registration.instructions)}>
          Copy agent instructions
        </button>
      </div>
      {note && <p role="status">{note}</p>}
      <p>
        {hint}{" "}
        <a href={manage} target="_blank" rel="noopener noreferrer">
          Manage existing apps
        </a>
      </p>
    </>
  );
}
