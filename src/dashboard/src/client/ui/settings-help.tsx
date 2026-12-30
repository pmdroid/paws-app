import { CircleHelp } from "lucide-react";
import { useId } from "react";

export function SettingsHelp({
  label,
  text,
  descriptionId,
}: {
  label: string;
  text: string;
  descriptionId?: string | undefined;
}) {
  const generatedId = useId();
  const id = descriptionId ?? generatedId;
  return (
    <span className="ds-help" data-settings-help={label} data-help-id={descriptionId}>
      <button
        type="button"
        className="ds-help-trigger"
        aria-label={"About " + label}
        aria-describedby={id}
      >
        <CircleHelp size={15} aria-hidden="true" />
      </button>
      <span id={id} role="tooltip" className="ds-help-tip" popover="auto">
        {text}
      </span>
    </span>
  );
}
