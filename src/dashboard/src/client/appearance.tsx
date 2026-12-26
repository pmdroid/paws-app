import { journalCaught } from "../journal";
import { useSyncExternalStore } from "react";
import { Check, Moon, SlidersHorizontal, Sun } from "lucide-react";
import { Button } from "./ui/button";

export type Appearance = "system" | "light" | "dark";
const STORAGE_KEY = "paws.appearance";
const listeners = new Set<() => void>();
let preference: Appearance = "system";
let systemDark = false;

export function parseAppearance(value: string | null): Appearance {
  return value === "light" || value === "dark" ? value : "system";
}

export function resolveAppearance(value: Appearance, dark: boolean): "light" | "dark" {
  return value === "system" ? (dark ? "dark" : "light") : value;
}

export function nextAppearance(resolved: "light" | "dark"): "light" | "dark" {
  return resolved === "dark" ? "light" : "dark";
}

function notify(): void {
  document.documentElement.classList.toggle(
    "dark",
    resolveAppearance(preference, systemDark) === "dark",
  );
  document.documentElement.classList.toggle(
    "light",
    resolveAppearance(preference, systemDark) === "light",
  );
  for (const listener of listeners) listener();
}

export function initializeAppearance(): void {
  try {
    preference = parseAppearance(localStorage.getItem(STORAGE_KEY));
  } catch (caughtError1) {
    journalCaught(caughtError1, "appearance.initializeAppearance.parseAppearance", null);
    preference = "system";
  }
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  systemDark = media.matches;
  media.addEventListener("change", () => {
    systemDark = media.matches;
    notify();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    preference = parseAppearance(event.newValue);
    notify();
  });
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function AppearanceControl() {
  const resolved = useSyncExternalStore(
    subscribe,
    () => resolveAppearance(preference, systemDark),
    () => "dark" as const,
  );
  const label = resolved === "dark" ? "Switch to light theme" : "Switch to dark theme";
  const Icon = resolved === "dark" ? Sun : Moon;
  return (
    <Button
      type="button"
      variant="neutral"
      size="icon"
      aria-label={label}
      title={label}
      onClick={() => chooseAppearance(nextAppearance(resolved))}
    >
      <Icon aria-hidden="true" />
    </Button>
  );
}

function chooseAppearance(value: Appearance) {
  preference = value;
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch (error) {
    journalCaught(error, "appearance.choose", null);
  }
  notify();
}

export function AppearanceChoices() {
  const resolved = useSyncExternalStore(
    subscribe,
    () => resolveAppearance(preference, systemDark),
    () => "dark",
  );
  return (
    <>
      <h2>Appearance</h2>
      <div className="adm-themes">
        {(["light", "dark"] as const).map((mode) => {
          const selected = mode === resolved;
          const name = mode === "dark" ? "Dark" : "Light";
          return (
            <button
              type="button"
              key={mode}
              aria-pressed={selected}
              onClick={() => chooseAppearance(mode)}
            >
              <div className={"adm-window " + name} aria-hidden="true">
                <i />
                <div>
                  <b />
                  <span />
                  <span />
                  <span />
                </div>
                <aside>
                  <b />
                  <span />
                  <span />
                </aside>
              </div>
              <span className="line">
                {mode === "dark" ? <Moon /> : <Sun />}
                {name}
                {selected && <Check className="ml-auto" />}
              </span>
            </button>
          );
        })}
      </div>
      <div className="adm-row">
        <SlidersHorizontal />
        <div className="adm-copy">
          <b>Show issue details</b>
          <small>Show the sidebar next to the agent transcript on this screen size.</small>
        </div>
        <button
          type="button"
          className="adm-switch"
          role="switch"
          aria-label="Show issue details"
          id="issue-details-preference"
        >
          <i />
        </button>
      </div>
    </>
  );
}
