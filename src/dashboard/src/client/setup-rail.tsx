import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { StatusGlyph } from "./ui/design";

export function SetupRail<T extends string>({
  title,
  sequence,
  current,
  visit,
  back,
  children,
  guided = false,
}: {
  title: string;
  sequence: { id: T; title: string; complete: boolean; detail?: ReactNode }[];
  current: number;
  visit?: (id: T) => void;
  back?: ReactNode;
  children?: ReactNode;
  guided?: boolean;
}) {
  const [mobile, toggle] = useState(false);
  const count = sequence.filter((s) => s.complete).length;
  const active = sequence[current]!;
  return (
    <aside className="ob-track">
      {back}
      <div className="ob-track-title">
        <b>{title}</b>
        <span>
          {count} of {sequence.length}
        </span>
      </div>
      <div
        className="ob-meter"
        aria-label="Completed steps"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={sequence.length}
        aria-valuenow={count}
      >
        {sequence.map((s) => (
          <span key={s.id} data-done={s.complete} />
        ))}
      </div>
      <button
        type="button"
        className="ob-mobile-step"
        aria-expanded={mobile}
        onClick={() => toggle(!mobile)}
      >
        Step {current + 1} of {sequence.length} · {active.title}
        <ChevronDown size={14} />
      </button>
      <nav className="ob-steps" data-open={mobile} aria-label="Setup steps">
        <ol role="list">
          {sequence.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                className={guided ? "ob-nav-step guide-step" : "ob-nav-step"}
                disabled={!visit || (guided && !s.complete)}
                onClick={() => {
                  toggle(false);
                  visit?.(s.id);
                }}
                aria-current={s === active ? "step" : undefined}
              >
                <StatusGlyph
                  state={s.complete ? "completed" : s === active ? "awaiting_input" : "queued"}
                  glyphOnly
                />
                <span>
                  {s.title}
                  {s.complete && s.detail && <small>{s.detail}</small>}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </nav>
      {children}
    </aside>
  );
}
