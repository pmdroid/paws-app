import type { StatusRequest } from "../contract";
import { Clock3, PanelRight } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server.browser";
export function mobileDetails() {
  return renderToStaticMarkup(
    <button
      type="button"
      className="btn sm work-details-open"
      data-issue-dialog="issue-details"
      aria-haspopup="dialog"
      aria-controls="issue-details"
      aria-expanded="false"
    >
      <PanelRight size={15} aria-hidden="true" />
      Details
    </button>,
  );
}

function inlineText(text: string) {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part, i) => (i % 2 ? <code key={i}>{part.slice(1, -1)}</code> : part));
}

// Why: Linear descriptions are plain text with Markdown. Keep unrecognized markup as text.
function descriptionBlocks(text: string) {
  if (/^\s*(?:```|~~~)/m.test(text)) return <p>{text}</p>;
  return text.split(/\r?\n(?:[ \t]*\r?\n)+/).map((block, index) => {
    const heading = /^#{1,6}[ \t]+(.+)$/.exec(block);
    if (heading) return <h3 key={index}>{inlineText(heading[1]!)}</h3>;
    const lines = block.split(/\r?\n/);
    if (lines.every((line) => /^[-*•]\s+/.test(line)))
      return (
        <ul key={index}>
          {lines.map((line, i) => (
            <li key={i}>{inlineText(line.replace(/^[-*•]\s+/, ""))}</li>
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
    <section className="work-request" aria-labelledby="issue-request-heading">
      <h2 id="issue-request-heading">Issue description</h2>
      <div id="issue-description">
        {description && <div data-request-description="">{descriptionBlocks(description)}</div>}
        {criteria.length > 0 && (
          <div data-request-acceptance="">
            <h3>Acceptance criteria</h3>
            <ul>
              {criteria.map((line, i) => (
                <li key={i}>{inlineText(line.replace(/^[-*•]\s+/, ""))}</li>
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
