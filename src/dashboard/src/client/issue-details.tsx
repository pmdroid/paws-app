import type { StatusRequest } from "../contract";
import { Clock3, PanelRight } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server.browser";
export function mobileDetails() {
  return renderToStaticMarkup(
    <button
      type="button"
      className="btn sm work-details-open"
      aria-label="Details"
      title="Details"
      data-issue-dialog="issue-details"
      aria-haspopup="dialog"
      aria-controls="issue-details"
      aria-expanded="false"
    >
      <PanelRight size={15} aria-hidden="true" />
      <span>Details</span>
    </button>,
  );
}

function inlineText(text: string) {
  return text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((part, i) => {
    if (i % 2 === 0) return part;
    return part.startsWith("`") ? (
      <code key={i}>{part.slice(1, -1)}</code>
    ) : (
      <strong key={i}>{part.slice(2, -2)}</strong>
    );
  });
}

// Why: Tracker descriptions are plain text with Markdown. Keep unrecognized markup as text.
export function descriptionBlocks(text: string) {
  if (/^\s*(?:```|~~~)/m.test(text)) return <p>{text}</p>;
  return text.split(/\r?\n(?:[ \t]*\r?\n)+/).map((block, index) => {
    const heading = /^#{1,6}[ \t]+(.+)$/.exec(block);
    if (heading) return <h3 key={index}>{inlineText(heading[1]!)}</h3>;
    const lines = block.split(/\r?\n/);
    if (lines.every((line) => /^\s*[-*•]\s+/.test(line)))
      return (
        <ul key={index}>
          {lines.map((line, i) => (
            <li key={i} className={/^\s/.test(line) ? "indented" : undefined}>
              {inlineText(line.replace(/^\s*[-*•]\s+/, ""))}
            </li>
          ))}
        </ul>
      );
    return <p key={index}>{inlineText(block)}</p>;
  });
}

export function originalRequest(request: StatusRequest | undefined) {
  const description = request?.description?.trim();
  const criteria = request?.acceptanceCriteria?.split(/\r?\n/).filter((line) => line.trim()) ?? [];
  if (!description && !criteria.length) return "";
  return renderToStaticMarkup(
    <section className="work-request" aria-label="Issue description">
      <div id="issue-description">
        {description && <div data-request-description="">{descriptionBlocks(description)}</div>}
        {criteria.length > 0 && (
          <div data-request-acceptance="">
            <h3>Acceptance criteria</h3>
            <ul>
              {criteria.map((line, i) => (
                <li key={i} className={/^\s/.test(line) ? "indented" : undefined}>
                  {inlineText(line.replace(/^\s*[-*•]\s+/, ""))}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>,
  );
}

export function issueTimestamp(started: string) {
  const [label, ...time] = started.split(" ");
  return started
    ? renderToStaticMarkup(
        <div className="issue-fact">
          <dt>
            <Clock3 size={15} aria-hidden="true" />
            {label}
          </dt>
          <dd>{time.join(" ").replace(/^at /, "")}</dd>
        </div>,
      )
    : "";
}
