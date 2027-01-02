import { MOVED_PLUGINS } from "../../../plugins/shipped";

const agentArt = {
  burst: "M12 2v20M2 12h20M5 5l14 14M19 5 5 19M8 3l8 18M3 16l18-8M21 16 3 8M16 3 8 21",
  frame: "M3 3h18v18H3zM9 8h6v8H9z",
  code: "M8 6l-6 6 6 6m8-12 6 6-6 6M14 3l-4 18",
};

function agentProvider(name: string) {
  const key = name.trim().toLowerCase();
  return MOVED_PLUGINS.find(
    (p) => p.kind === "agent-provider" && (p.id === key || p.label.toLowerCase() === key),
  );
}

export function AgentMark({ id }: { id?: string }) {
  const icon = id ? agentProvider(id.replace(/^agent-provider:/, ""))?.setupIcon : undefined;
  const size = id ? 19 : 17;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {id ? (
        <path d={agentArt[icon ?? "code"]} />
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 3 3 5-6" />
        </>
      )}
    </svg>
  );
}

// Why: Keep the same 24px marks as landing/src/agent-logos.ts (Simple Icons 16.35.0 and the site's review agent mark).
const paths = {
  burst:
    "M21 10.5h3v3h-3v3h-1.5v3H18v-3h-1.5v3H15v-3H9v3H7.5v-3H6v3H4.5v-3H3v-3H0v-3h3v-6h18Zm-15 0h1.5v-3H6Zm10.5 0H18v-3h-1.5z",
  code: "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z",
  frame: "M22 24H2V0h20zM17 4.8H7v14.4h10z",
};

export function agentMark(agent: string, feed = false): string {
  const icon = agentProvider(agent)?.setupIcon;
  if (!icon) return "";
  return `<svg class="agent-mark${feed ? " issue-feed-icon" : ""}" data-agent-mark="${icon}" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" stroke="none" d="${paths[icon]}"/></svg>`;
}

function reviewCommand(line: string) {
  const match =
    /^Running (\S+) (?:exec review of|\/code-review) ([0-9a-f]{7}\.\.[0-9a-f]{7})\.$/i.exec(line);
  const agent = match && agentProvider(match[1]!);
  if (!match || !agent) return null;
  return { agent, range: match[2] };
}

// Why: Older runs stored reviewer progress as an agent post without a source flag.
export function matchesReviewer(line: string, reviewer: string) {
  const review = reviewCommand(line);
  return !!review && review.agent === agentProvider(reviewer);
}

export function reviewNotice(line: string): string | null {
  const review = reviewCommand(line);
  if (!review) return null;
  const { agent, range } = review;
  return `<span class="issue-review-agent">${agentMark(agent.id)}${agent.label} review started</span> <code>${range}</code>`;
}
