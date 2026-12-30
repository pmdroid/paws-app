import type { StatusRequest } from "../contract";
import { ChevronDown, Clock3, History, PanelRight } from "lucide-react";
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

export function originalRequest(request: StatusRequest | undefined, key: string, open: boolean) {
  const description = request?.description?.trim();
  const criteria = request?.acceptanceCriteria?.split(/\r?\n/).filter((line) => line.trim()) ?? [];
  if (!description && !criteria.length) return "";
  return renderToStaticMarkup(
    <details className="work-request" open={open}>
      <summary
        id="issue-request-toggle"
        data-action="section-toggle"
        data-item={key}
        data-open={String(open)}
        data-attempt="1"
        aria-controls="issue-description"
        aria-expanded={open}
      >
        Issue description
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div id="issue-description">
        {description && <p data-request-description="">{description}</p>}
        {criteria.length > 0 && (
          <div data-request-acceptance="">
            <h3>Acceptance criteria</h3>
            <ul>
              {criteria.map((line, i) => (
                <li key={i}>{line.replace(/^[-*•]\s+/, "")}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>,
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

export function historyButton() {
  return renderToStaticMarkup(
    <button
      type="button"
      className="issue-link-button"
      data-issue-dialog="issue-history"
      aria-haspopup="dialog"
    >
      <History size={15} aria-hidden="true" />
      Run history
    </button>,
  );
}
