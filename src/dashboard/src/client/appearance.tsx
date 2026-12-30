import { preferenceKey } from "./workspace-identity";
import { journalCaught } from "../journal";
import { useSyncExternalStore } from "react";
import { Check, Moon, Sun } from "lucide-react";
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

export function loadPersonalAppearance(): void {
  try {
    preference = parseAppearance(localStorage.getItem(preferenceKey(STORAGE_KEY)));
  } catch (caughtError1) {
    journalCaught(caughtError1, "appearance.initializeAppearance.parseAppearance", null);
    preference = "system";
  }
  notify();
}
export function initializeAppearance(): void {
  loadPersonalAppearance();
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  systemDark = media.matches;
  media.addEventListener("change", () => {
    systemDark = media.matches;
    notify();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== preferenceKey(STORAGE_KEY) && event.key !== null) return;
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
    localStorage.setItem(preferenceKey(STORAGE_KEY), preference);
  } catch (error) {
    journalCaught(error, "appearance.choose", null);
  }
  notify();
}

export function AppearanceChoices() {
  const choice = useSyncExternalStore(
    subscribe,
    () => preference,
    () => "system",
  );
  const resolved = useSyncExternalStore(
    subscribe,
    () => resolveAppearance(preference, systemDark),
    () => "dark",
  );
  return (
    <>
      <div className="appearance-heading">
        <h2>Appearance</h2>
        {choice === "system" ? (
          <span className="muted-copy">Using system theme</span>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            onClick={() => chooseAppearance("system")}
          >
            Use system theme
          </Button>
        )}
      </div>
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
    </>
  );
}
