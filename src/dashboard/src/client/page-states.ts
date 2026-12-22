import type { ItemState } from "../contract";
import { esc } from "./format";
import { statusGlyph } from "./ui/design-markup";

/** One compact line for something that did not load, with Retry when `retry` names its attribute. */
export function errorBanner(title: string, detail = "", retry = ""): string {
  const text = [title && `<b>${esc(title)}</b>`, esc(detail)].filter(Boolean).join(" ");
  return `<div class="page-error" role="alert">${stateGlyph("needs_human")}<span>${text}</span>${retry ? `<button class="btn" type="button" ${retry}>Retry</button>` : ""}</div>`;
}

export type SetupStepState = "done" | "next" | "todo";

const STEP_GLYPHS = {
  done: ["merged", "Done"],
  next: ["awaiting_input", "Next"],
  todo: ["queued", "Not started"],
} as const satisfies Record<SetupStepState, readonly [ItemState, string]>;

/** One setup step. `hint` and `side` are markup: the line under the title and the row's right end. */
export function setupStep(step: {
  state: SetupStepState;
  title: string;
  hint?: string;
  side?: string;
}): string {
  const [glyph, label] = STEP_GLYPHS[step.state];
  return `<li class="setup-step" data-setup-step="${step.state}"${step.state === "next" ? ' aria-current="step"' : ""}>${stateGlyph(glyph)}<div><span class="setup-step-title">${esc(step.title)}</span><span class="sr-only">${label}</span>${step.hint ? `<p class="setup-step-hint">${step.hint}</p>` : ""}</div>${step.side ? `<div class="setup-step-side">${step.side}</div>` : ""}</li>`;
}

function stateGlyph(state: ItemState): string {
  return `<div aria-hidden="true">${statusGlyph({ state, glyphOnly: true })}</div>`;
}
