# Paws dashboard design system

Direction: dense, quiet, keyboard-first control plane (Linear-like). One accent. Hierarchy comes from grouping, weight and position, not from boxes and colour. Tokens live in `src/dashboard/src/client/theme.css`. Shared primitives live in `src/dashboard/src/client/ui/`. Agents changing dashboard markup or styles must follow this document.

## Tokens

* Fonts: Inter (UI), Geist Mono (IDs, SHAs, PR numbers, kbd only). No display fonts.
* Type scale (only these four): 12 meta/column heads/chips · 13 body/rows/controls · 15 section titles · 20 page/issue title. Weights 400/500/600. Letter-spacing -0.006em body, -0.01 to -0.02em headings.
* Spacing: 4 / 8 / 12 / 16 / 24 / 32. List row 32px, control 28px, top bar 44px, sidebar 216px, detail rail 240px.
* Grays (light): g0 #fff, g1 #fafafb, g2 #f4f4f6, g3 #ececef, g4 #e1e1e6, g5 #cdcdd5, g6 #9696a2 (icons only), g7 #6b6b77 (tertiary text), g8 #4a4a55 (secondary), g9 #17171c (primary). Dark ramp is in `html.dark`.
* Accent (single): #5b5bd6, hover #4f4fc4, tint #eeeefb, text on tint #3d3da6. Used for primary buttons, links, selection bar, focus, "in progress" glyphs.
* Signal colours, glyphs and one blocking callout only: wait #b86e00, ok #2b9a5f, bad #d23f3f. Never fill rows or pills.
* Radius: 4px controls/chips, 6px surfaces/popovers. Borders: 1px hairline g3 (g4 for controls). Shadows: popovers only.

## Rules

 1. Status = glyph shape (dashed circle queued, half circle running, ring+dot needs input, arrow merge queue, check merged, x needs a person) plus neutral text. Never a coloured pill, never a raw enum like `awaiting_input`.
 2. Lists are rows, not cards: 32px, hairline separators, group headers ordered by what needs the user first (Needs you, In flight, Merge queue, Queued, Done). Show real detail in the last column, never a column of dashes.
 3. No card inside a card. Page sections are separated by headings and hairlines. A bordered panel is allowed only for the step strip and popovers.
 4. Detail pages: title, one status line, and the next action or result. Use a short step strip or properties rail only when it helps with the current task; neither is required. Keep sections as line lists. No dot-separated meta runs.
 5. Mono only for identifiers. Prose and labels are Inter.
 6. No gradients, emoji, decorative icons or drop shadows on content. Icons 16px, 1.6 stroke, gray.
 7. Minimum text contrast: g7 on white or better for any text. g6 is never text.
 8. Every list and page declares its keys in the footer (j k, enter, /, g then letter, ?). ⌘K is the single jump/search entry.
 9. Filters are chips and a `/` filter field in the toolbar, not full-width labelled inputs above the table.
10. Verify each change with a 1440x900 screenshot next to the reference mockup before merging.

## What belongs on a page

Before adding a block that would be closed by default, name the task it helps the reader do.

* **Show it directly** if it affects what someone should do now: the active stage, what is blocked, an approval request, or the next useful action. Do not make people expand a section to learn that a check failed or that Paws needs their input.
* **Leave it off the page** if it only repeats status or adds routine events and metadata people do not need for that task. Do not keep a generic collapsed section just because the data exists.
* **Link to a focused view** when the information is useful for a different task. Use specific labels such as **Open failed check**, **Full check log**, or **Audit history**. Preserve the underlying evidence and its access controls; simplifying a page does not erase the audit trail.

Apply this to issue detail, Overview, Issues, Merge queue and Runners. A dense page needs better prioritization, not more disclosure controls.

### Issue detail

* Keep the issue title, current stage, blocking decision or result, and next action visible. Say **No action needed** when that is true. A status banner and a card should not repeat the same message.
* For a Simple view, show a short stage strip and active checks or timings when they help someone understand the wait. Do not add generic closed **Checks & evidence** or **Activity** drawers. Provide a direct link to the specific evidence or to Detailed when there is a concrete reason to use it.
* For a Detailed view, show concurrent checks separately, with their actual status and elapsed time. Show the latest available output of the selected check inline. If no output is available or it is stale, say so. Use a link for the full log or audit history rather than expanding a whole transcript on the page. Keep check output scoped to the correct attempt and the viewer's permissions.
* Detailed shows a bounded **Agent transcript** feed of the shown run: the latest 20 updates the issue resource already serves to this viewer, oldest first. Each entry is an icon on a vertical line (agent, command, edit, result, failure, question, reply, Paws step), a bold title and its time, then the text or a fold. Command output, diff previews and long updates open in place in a fold with a line count; an opened fold shows at most 40 lines or 4,000 characters (a diff keeps its start, command output its end) and says what was cut. Diffs start open; a fold someone opens or closes stays that way across refreshes. The full transcript page draws the same entries, times and diff colours for every session, under the heading **Full agent transcript**, with the latest session's last command output open. The heading's **Open full transcript** link is the only route to long logs and complete history. Do not page or search inside the feed. When Paws has had no recent report from the run, say that the latest updates may be missing.
* A **Steer the agent** form sits above the transcript in both views while the item's session takes a message: a 15px prompt, an optional reason, and a box with the message field and a primary **Send** that stays off until there is text (Ctrl or Cmd with Enter sends). It posts the session message, so it reaches the agent as a reply in its session would. It is not shown while Paws waits for a decision, which has its own form, or on finished or stopped work, where the Session section keeps its message box.
* The issue view is a personal preference, not a workspace permission. Put useful predictions in Detailed only when enough comparable history supports a clearly labeled range. Do not show a precise countdown or conflate check time with time waiting for CI, people, or runner capacity.

### Copy and review evidence

Write the reason and the next action first. Say what an approval authorizes and what it does not; keep the exact reviewed version, access checks, and audit record. Linear and GitHub can mirror a short summary, but Paws owns the decision. Closeout should lead with the failed check or blocker and link to the full evidence. **Not run**, **waiting**, and **inconclusive** never mean **passed**.

## Settings pages

User and workspace settings use a two-column row, not cards.

* Page title at 20px and a one-line lede. Page actions sit in the header (Add account) or in a chrome save bar above the shortcut footer, never as a sticky overlay on the form.
* Each section is a 15px heading with a hairline above it. Rows inside a section are separated by the same hairline, not by a card.
* Each setting is a row: a 280px left column (13px medium label, 12px hint in g7) and controls on the right.
* Controls share one width, 100% up to 400px: selects, text fields, textareas. Do not place two selects in one row.
* Checkboxes and radios are 14px. Checkboxes have a 3px radius, radios are a circle. On = accent fill (or a filled dot). Disabled-and-on uses g5, never a native control.
* Use a 28×16px toggle for a binary that is off by default and uncommon or dangerous, such as auto-approving high-risk changes.
* In a long settings form, a coherent, rarely changed group may use a fold row if it is genuinely useful: label on the left, current value and a chevron on the right, same hairline. Required settings, blocking errors, and controls for the current task stay visible. This exception is not the default for issue or other work pages.
* Account lists (Agent accounts) are rows under a 15px agent heading: name, usage, status glyph, action. Usage is a 4px accent bar with the percent and reset time beside it, never text on the bar.

## CSS reference: mockup `style.css`

The mockup stylesheet is the source of the token values and the primitive CSS. Port it; do not copy class names blindly.

>>> proposed/src/style.css

```css
/* Paws dashboard — proposed design system. See ../../design-system.md */
:root {
  --font-sans: "Inter", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, "SF Mono", monospace;

  /* type scale: 4 steps */
  --t-meta: 12px;   /* metadata, column heads, chips, kbd */
  --t-body: 13px;   /* rows, controls, body */
  --t-head: 15px;   /* section titles */
  --t-title: 20px;  /* page / issue title */

  /* spacing: 4px base */
  --s-1: 4px; --s-2: 8px; --s-3: 12px; --s-4: 16px; --s-5: 24px; --s-6: 32px;

  /* neutrals (light) */
  --g0: #ffffff; --g1: #fafafb; --g2: #f4f4f6; --g3: #ececef; --g4: #e1e1e6;
  --g5: #cdcdd5; --g6: #9696a2; --g7: #6b6b77; --g8: #4a4a55; --g9: #17171c;

  /* one accent */
  --accent: #5b5bd6; --accent-hover: #4f4fc4; --accent-bg: #eeeefb; --accent-fg: #3d3da6;

  /* signal colours: glyphs and the one blocking callout, never fills on rows */
  --wait: #b86e00; --wait-bg: #fdf5e6;
  --ok: #2b9a5f;
  --bad: #d23f3f; --bad-bg: #fdeeee;

  --radius-s: 4px; --radius-m: 6px;
  --row: 32px; --control: 28px;
  --pop-shadow: 0 8px 24px rgb(20 20 30 / 12%), 0 0 0 1px var(--g4);
}
html.dark {
  --g0: #0e0e11; --g1: #131316; --g2: #1a1a1f; --g3: #222228; --g4: #2c2c34;
  --g5: #3d3d47; --g6: #70707c; --g7: #9393a0; --g8: #b8b8c3; --g9: #ededf2;
  --accent: #8b8bf0; --accent-hover: #a0a0f5; --accent-bg: #1f1f3d; --accent-fg: #b9b9fa;
  --wait: #e5a13a; --wait-bg: #2a2110; --ok: #4cc283; --bad: #f06b6b; --bad-bg: #2d1717;
  --pop-shadow: 0 8px 24px rgb(0 0 0 / 50%), 0 0 0 1px var(--g4);
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { height: 100%; }
body { font: 400 var(--t-body)/20px var(--font-sans); color: var(--g9); background: var(--g0);
  font-feature-settings: "cv11", "ss03", "tnum"; letter-spacing: -0.006em; -webkit-font-smoothing: antialiased; }
.mono { font-family: var(--font-mono); font-feature-settings: normal; letter-spacing: 0; }
a { color: inherit; text-decoration: none; }
.app { display: grid; grid-template-columns: 216px 1fr; height: 100vh; overflow: hidden; }

/* sidebar */
.side { background: var(--g1); border-right: 1px solid var(--g3); display: flex; flex-direction: column; padding: var(--s-2); gap: var(--s-1); }
.ws { display: flex; align-items: center; gap: var(--s-2); height: 32px; padding: 0 var(--s-2); font-weight: 600; font-size: var(--t-body); }
.ws i { width: 18px; height: 18px; border-radius: var(--radius-s); background: var(--accent); color: #fff; display: grid; place-items: center; font: 600 11px var(--font-sans); font-style: normal; }
.nav-label { padding: var(--s-3) var(--s-2) var(--s-1); font-size: var(--t-meta); color: var(--g7); font-weight: 500; }
.nav a { display: flex; align-items: center; gap: var(--s-2); height: var(--control); padding: 0 var(--s-2); border-radius: var(--radius-s); color: var(--g8); }
.nav a svg { width: 16px; height: 16px; stroke: var(--g7); fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; flex: none; }
.nav a:hover { background: var(--g2); }
.nav a.on { background: var(--g3); color: var(--g9); font-weight: 500; }
.nav a.on svg { stroke: var(--g9); }
.nav a .n { margin-left: auto; font-size: var(--t-meta); color: var(--g7); font-variant-numeric: tabular-nums; }
.nav a .n.hot { color: var(--wait); font-weight: 600; }
.side .foot { margin-top: auto; display: flex; align-items: center; gap: var(--s-2); padding: var(--s-2); color: var(--g7); font-size: var(--t-meta); }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ok); }

/* main */
.main { display: flex; flex-direction: column; min-width: 0; overflow: hidden; }
.top { height: 44px; flex: none; display: flex; align-items: center; gap: var(--s-3); padding: 0 var(--s-5); border-bottom: 1px solid var(--g3); }
.crumbs { color: var(--g7); display: flex; gap: var(--s-2); align-items: center; }
.crumbs b { color: var(--g9); font-weight: 500; }
.crumbs .sep { color: var(--g5); }
.top .sp { flex: 1; }
.btn { display: inline-flex; align-items: center; gap: var(--s-2); height: var(--control); padding: 0 var(--s-3); border: 1px solid var(--g4); background: var(--g0); border-radius: var(--radius-s); font: 500 var(--t-body)/1 var(--font-sans); color: var(--g9); }
.btn:hover { background: var(--g2); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.ghost { border-color: transparent; color: var(--g8); background: transparent; }
.btn.ghost:hover { background: var(--g2); }
.btn svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.search { display: inline-flex; align-items: center; gap: var(--s-2); height: var(--control); padding: 0 var(--s-2) 0 var(--s-3); border: 1px solid var(--g4); border-radius: var(--radius-s); color: var(--g7); min-width: 240px; }
.search svg { width: 14px; height: 14px; stroke: var(--g6); fill: none; stroke-width: 1.6; }
.search .sp { flex: 1; }
kbd { font: 500 var(--t-meta)/18px var(--font-mono); letter-spacing: 0; color: var(--g7); background: var(--g2); border: 1px solid var(--g4); border-bottom-width: 2px; border-radius: var(--radius-s); padding: 0 5px; }
.content { flex: 1; overflow: auto; }
.keys { flex: none; height: 32px; display: flex; align-items: center; gap: var(--s-4); padding: 0 var(--s-5); border-top: 1px solid var(--g3); color: var(--g7); font-size: var(--t-meta); }
.keys span { display: inline-flex; gap: 6px; align-items: center; }

/* toolbar */
.bar { display: flex; align-items: center; gap: var(--s-3); height: 44px; padding: 0 var(--s-5); border-bottom: 1px solid var(--g3); }
.bar h1 { font-size: var(--t-head); font-weight: 600; letter-spacing: -0.01em; margin-right: var(--s-2); }
.tabs { display: flex; gap: 2px; }
.tabs a { height: var(--control); display: inline-flex; align-items: center; gap: 6px; padding: 0 var(--s-3); border-radius: var(--radius-s); color: var(--g7); font-weight: 500; }
.tabs a .n { font-weight: 400; color: var(--g6); font-variant-numeric: tabular-nums; }
.tabs a.on { background: var(--g3); color: var(--g9); }
.tabs a.on .n { color: var(--g7); }
.chip { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 var(--s-2); border: 1px dashed var(--g5); border-radius: var(--radius-s); color: var(--g7); font-size: var(--t-meta); }
.bar .sp { flex: 1; }

/* rows */
.group { display: flex; align-items: center; gap: var(--s-2); height: 32px; padding: 0 var(--s-5); background: var(--g1); border-bottom: 1px solid var(--g3); font-weight: 500; }
.group .n { color: var(--g7); font-weight: 400; }
.group.hot svg { color: var(--wait); }
.rows { }
.r { display: grid; align-items: center; height: var(--row); padding: 0 var(--s-5); border-bottom: 1px solid var(--g3); gap: var(--s-3); position: relative; }
.r:hover { background: var(--g1); }
.r.sel { background: var(--accent-bg); }
.r.sel::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 2px; background: var(--accent); }
.issues .r { grid-template-columns: 16px 72px minmax(0, 1fr) 140px 72px 270px 48px; }
.r .id { font: 400 var(--t-meta)/1 var(--font-mono); color: var(--g7); }
.r .title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.r .title .by { margin-left: var(--s-2); color: var(--g7); font-size: var(--t-meta); }
.r .meta { color: var(--g7); font-size: var(--t-meta); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.r .age { color: var(--g7); font-size: var(--t-meta); text-align: right; font-variant-numeric: tabular-nums; }
.r .why { color: var(--g8); font-size: var(--t-meta); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.r .why.wait { color: var(--wait); }
.colhead { height: 28px; font-size: var(--t-meta); color: var(--g7); font-weight: 500; background: var(--g0); position: sticky; top: 0; z-index: 1; }
.colhead:hover { background: var(--g0); }
.pill { display: inline-flex; align-items: center; gap: 6px; font-size: var(--t-meta); color: var(--g8); }
.g { width: 14px; height: 14px; flex: none; display: block; }

/* detail */
.detail { display: grid; grid-template-columns: minmax(0, 1fr) 240px; min-height: 100%; }
.doc { padding: var(--s-5) var(--s-6) var(--s-6); width: 100%; }
.rail { border-left: 1px solid var(--g3); padding: var(--s-5) var(--s-4); background: var(--g1); }
.doc .idrow { display: flex; align-items: center; gap: var(--s-3); color: var(--g7); font-size: var(--t-meta); margin-bottom: var(--s-2); }
.doc h1 { font-size: var(--t-title); line-height: 28px; font-weight: 600; letter-spacing: -0.02em; }
.doc .lede { margin-top: var(--s-2); color: var(--g8); }
.doc .lede b { color: var(--g9); font-weight: 500; }
.steps { display: flex; margin: var(--s-4) 0 var(--s-5); border: 1px solid var(--g4); border-radius: var(--radius-m); }
.steps div { flex: 1; padding: var(--s-2) var(--s-3); display: flex; flex-direction: column; gap: 2px; border-left: 1px solid var(--g4); min-width: 0; }
.steps div:first-child { border-left: 0; }
.steps .k { display: flex; align-items: center; gap: 6px; font-weight: 500; color: var(--g8); }
.steps .v { font-size: var(--t-meta); color: var(--g7); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.steps .now { background: var(--g1); }
.steps .now .k { color: var(--g9); }
.steps .todo .k { color: var(--g6); font-weight: 400; }
.sec { margin-top: var(--s-5); }
.sec > h2 { display: flex; align-items: center; gap: var(--s-2); font-size: var(--t-head); font-weight: 600; letter-spacing: -0.01em; height: 28px; margin-bottom: var(--s-1); }
.sec > h2 .sub { font-weight: 400; font-size: var(--t-body); color: var(--g7); }
.sec > h2 .sp { flex: 1; }
.sec > h2 a { font-size: var(--t-meta); font-weight: 500; color: var(--accent); }
.lines .l { display: grid; grid-template-columns: 16px 1fr auto; gap: var(--s-3); align-items: center; min-height: 32px; border-top: 1px solid var(--g3); }
.lines .l:last-child { border-bottom: 1px solid var(--g3); }
.lines .l .sub { color: var(--g7); font-size: var(--t-meta); }
.lines .l .r2 { color: var(--g7); font-size: var(--t-meta); font-variant-numeric: tabular-nums; text-align: right; }
.lines.hist .l { grid-template-columns: 56px 16px 1fr auto; }
.callout { display: flex; gap: var(--s-3); align-items: flex-start; padding: var(--s-3); border-radius: var(--radius-m); background: var(--bad-bg); margin: 0 0 var(--s-5); }
.callout b { font-weight: 600; }
.callout .sub { color: var(--g8); }
.callout a { color: var(--bad); font-weight: 500; }
.props { display: grid; grid-template-columns: 88px 1fr; row-gap: var(--s-2); align-items: center; }
.props dt { color: var(--g7); font-size: var(--t-meta); }
.props dd { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.rail h3 { font-size: var(--t-meta); font-weight: 500; color: var(--g7); margin: var(--s-5) 0 var(--s-2); }
.rail h3:first-child { margin-top: 0; }
.link { color: var(--accent); }
.bars { display: inline-flex; gap: 2px; }
.bars i { width: 12px; height: 4px; border-radius: 1px; background: var(--g4); }
.bars i.f { background: var(--accent); }
.bars i.h { background: var(--ok); }

/* merge queue */
.lane { padding: var(--s-4) var(--s-5) 0; }
.lane > .hd { display: flex; align-items: baseline; gap: var(--s-3); height: 28px; }
.lane > .hd b { font-size: var(--t-head); font-weight: 600; letter-spacing: -0.01em; }
.lane > .hd .sub { color: var(--g7); font-size: var(--t-meta); }
.lane > .hd .sp { flex: 1; }
.mq .r { grid-template-columns: 20px 72px minmax(0, 1fr) 56px 260px 64px; margin: 0 calc(var(--s-5) * -1); }
.mq .r.open { height: auto; padding-top: 6px; padding-bottom: 6px; align-items: start; }
.mq .r .pos { font: 500 var(--t-meta)/1 var(--font-mono); color: var(--g7); text-align: center; }
.pr { font: 400 var(--t-meta)/1 var(--font-mono); color: var(--accent); }
.pipe { display: flex; align-items: center; gap: 6px; font-size: var(--t-meta); color: var(--g8); min-width: 0; }
.pipe .seg { display: inline-flex; gap: 2px; flex: none; }
.pipe .seg i { width: 14px; height: 4px; border-radius: 1px; background: var(--g4); }
.pipe .seg i.d { background: var(--ok); } .pipe .seg i.n { background: var(--accent); }
.detailrow { grid-column: 3 / -1; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--s-2); padding: 4px 0 6px; }
.detailrow div { display: flex; align-items: center; gap: 6px; font-size: var(--t-meta); color: var(--g8); height: 24px; }
.detailrow div.todo { color: var(--g7); }
.pop { position: absolute; background: var(--g0); border-radius: var(--radius-m); box-shadow: var(--pop-shadow); }
.scrim { position: absolute; inset: 0; background: rgb(10 10 15 / 18%); }
.empty { color: var(--g7); padding: var(--s-3) 0; font-size: var(--t-body); }
.done .r { color: var(--g8); }
.i14 svg{width:14px;height:14px}
.pop{z-index:6}.scrim{z-index:5}

/* sidebar subnav (settings / workspace) */
.side { overflow: auto; }
.subnav { margin: 2px 0 4px 20px; padding-left: 8px; border-left: 1px solid var(--g3); display: flex; flex-direction: column; gap: 1px; }
.subnav a { display: flex; align-items: center; height: 24px; padding: 0 var(--s-2); border-radius: var(--radius-s); color: var(--g8); font-size: var(--t-body); }
.subnav a:hover { background: var(--g2); }
.subnav a.on { background: var(--g3); color: var(--g9); font-weight: 500; }
.subnav .search { min-width: 0; width: 100%; height: 24px; margin: 2px 0 4px; font-size: var(--t-meta); }

/* home */
.home .r { grid-template-columns: 16px 72px minmax(0, 1fr) minmax(0, 280px) 64px 52px; }
.home .act { font-size: var(--t-meta); font-weight: 500; color: var(--accent); text-align: right; }
.tally { display: flex; align-items: center; gap: var(--s-4); color: var(--g7); font-size: var(--t-meta); }
.tally b { color: var(--g9); font-weight: 600; }
.tally .hot { color: var(--wait); }
.tally .hot b { color: var(--wait); }

/* settings pages */
.set { padding: var(--s-4) var(--s-6) var(--s-5); max-width: 1080px; }
.set-head { margin-bottom: var(--s-4); display: flex; align-items: flex-start; gap: var(--s-4); }
.set-head .copy { flex: 1; min-width: 0; }
.set-head h1 { font-size: var(--t-title); font-weight: 600; letter-spacing: -0.02em; line-height: 28px; }
.set-head .lede { margin-top: 4px; color: var(--g8); max-width: 52rem; }
.set-sec { font-size: var(--t-head); font-weight: 600; letter-spacing: -0.01em; padding: 14px 0 6px; border-top: 1px solid var(--g3); margin-top: var(--s-2); }
.set-sec:first-of-type { border-top: 0; margin-top: 0; padding-top: 0; }
.set-row { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: var(--s-5); padding: 10px 0; border-top: 1px solid var(--g3); align-items: start; }
.set-row .lbl { font-weight: 500; }
.set-row .hint { margin-top: 2px; color: var(--g7); font-size: var(--t-meta); line-height: 18px; }
.set-row .ctrl { display: flex; flex-direction: column; gap: var(--s-2); min-width: 0; padding-top: 1px; }
.set-row.fold { align-items: center; padding: 0; min-height: 36px; cursor: default; }
.set-row.fold .lbl { font-weight: 500; }
.set-row.fold .val { color: var(--g7); font-size: var(--t-meta); display: flex; align-items: center; justify-content: space-between; gap: var(--s-3); }
.set-row.fold .val svg { width: 12px; height: 12px; stroke: var(--g6); }
.ctrl-w { width: 100%; max-width: 400px; }
.sel, .area { height: var(--control); padding: 0 28px 0 10px; border: 1px solid var(--g4); border-radius: var(--radius-s); background: var(--g0) url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' fill='none' stroke='%236b6b77' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'><path d='M4 6l4 4 4-4'/></svg>") no-repeat right 8px center; font: 400 var(--t-body)/var(--control) var(--font-sans); color: var(--g9); appearance: none; -webkit-appearance: none; }
.area { height: 88px; padding: 8px 10px; resize: none; line-height: 18px; background-image: none; font-family: var(--font-mono); font-size: var(--t-meta); letter-spacing: 0; }
.area[readonly] { background: var(--g1); color: var(--g8); }
.choice { display: flex; align-items: flex-start; gap: var(--s-2); min-height: 24px; font-size: var(--t-body); }
.choice .box, .choice .dot { width: 14px; height: 14px; flex: none; margin-top: 3px; border: 1.5px solid var(--g5); border-radius: 3px; background: var(--g0); display: grid; place-items: center; }
.choice .dot { border-radius: 50%; }
.choice.on .box { background: var(--accent); border-color: var(--accent); }
.choice.on .box::after { content: ""; width: 8px; height: 5px; border: 1.5px solid #fff; border-top: 0; border-right: 0; transform: rotate(-45deg) translate(0, -1px); }
.choice.on .dot { border-color: var(--accent); }
.choice.on .dot::after { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
.choice.off { color: var(--g7); }
.choice.on.off .box { background: var(--g5); border-color: var(--g5); }
.choice.on.off .box::after { border-color: #fff; }
.choice .note { display: block; color: var(--g7); font-size: var(--t-meta); line-height: 18px; margin-top: 2px; }
.toggle { display: inline-flex; align-items: center; gap: var(--s-2); }
.toggle i { width: 28px; height: 16px; border-radius: 8px; background: var(--g4); position: relative; flex: none; }
.toggle i::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: #fff; }
.toggle.on i { background: var(--accent); }
.toggle.on i::after { left: 14px; }
.pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s-3); max-width: 640px; }
.pair .cap { font-size: var(--t-meta); font-weight: 500; margin-bottom: 4px; }
.pair .sub { color: var(--g7); font-size: var(--t-meta); margin-top: 4px; line-height: 16px; }
.savebar { flex: none; display: flex; align-items: center; gap: var(--s-2); height: 44px; background: var(--g0); border-top: 1px solid var(--g3); padding: 0 var(--s-6); }

/* agent accounts */
.acct { padding: 0; }
.acct .set-head { padding: var(--s-5) var(--s-6) 0; margin-bottom: 0; }
.acct-sec { padding: var(--s-3) var(--s-6) var(--s-1); font-size: var(--t-head); font-weight: 600; letter-spacing: -0.01em; border-top: 1px solid var(--g3); margin-top: var(--s-3); }
.acct-sec:first-of-type { border-top: 0; }
.acct-row { display: grid; grid-template-columns: 200px minmax(0, 1fr) 88px 72px; gap: var(--s-4); align-items: start; padding: var(--s-3) var(--s-6); border-top: 1px solid var(--g3); }
.acct-row .name { font-weight: 500; padding-top: 2px; }
.acct-row .name .ago { display: block; font-weight: 400; color: var(--g7); font-size: var(--t-meta); margin-top: 2px; }
.usage { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.usage .ln { display: grid; grid-template-columns: 24px minmax(0, 1fr) 36px auto; gap: var(--s-2); align-items: center; font-size: var(--t-meta); color: var(--g7); }
.usage .ln b { font-weight: 500; color: var(--g9); font-variant-numeric: tabular-nums; text-align: right; }
.bar-t { height: 4px; background: var(--g3); border-radius: 2px; overflow: hidden; }
.bar-t i { display: block; height: 100%; background: var(--accent); border-radius: 2px; }
.acct-row .st { display: flex; align-items: center; gap: 6px; font-size: var(--t-meta); color: var(--g8); padding-top: 2px; }
.acct-row .acts { display: flex; justify-content: flex-end; padding-top: 0; }
```

>>>

## JS reference: mockup `app.js` (icons, glyphs, shell)

>>> proposed/src/app.js

```js
const I = {
  overview: '<path d="M2 2h5v5H2zM9 2h5v3H9zM9 7h5v7H9zM2 9h5v5H2z"/>',
  issues: '<circle cx="8" cy="8" r="6"/><path d="M5.5 8.2l1.8 1.8 3.2-3.8"/>',
  questions: '<circle cx="8" cy="8" r="6"/><path d="M6.4 6.3a1.7 1.7 0 113 1c-.6.5-1.4.8-1.4 1.6M8 11v.01"/>',
  notebooks: '<path d="M3 2.5h8.5A1.5 1.5 0 0113 4v9.5H4.5A1.5 1.5 0 013 12zM3 12a1.5 1.5 0 011.5-1.5H13"/>',
  merge: '<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="8" r="1.5"/><path d="M4 5v6M10.5 8H8a4 4 0 01-4-3"/>',
  findings: '<path d="M8 2l6 11H2zM8 6.5v3M8 11.5v.01"/>',
  improve: '<path d="M8 2a4 4 0 00-2 7.5V11h4V9.5A4 4 0 008 2zM6.5 13.5h3"/>',
  runners: '<rect x="2" y="3" width="12" height="4" rx="1"/><rect x="2" y="9" width="12" height="4" rx="1"/><path d="M4.5 5h.01M4.5 11h.01"/>',
  ws: '<path d="M3 14V3h7v11M10 6.5h3V14M5.5 5.5h2M5.5 8h2M5.5 10.5h2"/>',
  gear: '<circle cx="8" cy="8" r="2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/>',
  ext: '<path d="M6 3H3v10h10v-3M9 3h4v4M13 3L7.5 8.5"/>',
  chev: '<path d="M4 6l4 4 4-4"/>',
  flame: '<path d="M8 2l6 11H2z"/>',
};
const icon = (n, cls = "") => `<svg viewBox="0 0 16 16" class="${cls}" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke="currentColor" stroke-width="1.6">${I[n]}</svg>`;
/* status glyphs: shape carries the state, colour only reinforces it */
const G = (s) => {
  const c = { queued: "var(--g6)", running: "var(--accent)", verifying: "var(--accent)", awaiting: "var(--wait)", mq: "var(--ok)", merged: "var(--ok)", human: "var(--bad)", stopped: "var(--g6)" }[s];
  const body = {
    queued: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2.2 2.2"/>',
    running: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 3.6a3.4 3.4 0 010 6.8z" fill="currentColor"/>',
    verifying: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 3.6a3.4 3.4 0 013.4 3.4A3.4 3.4 0 017 10.4z M7 3.6A3.4 3.4 0 003.6 7 3.4 3.4 0 007 10.4z" fill="currentColor" opacity=".35"/><path d="M7 3.6a3.4 3.4 0 010 6.8z" fill="currentColor"/>',
    awaiting: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="7" cy="7" r="1.8" fill="currentColor"/>',
    mq: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.8 7h4.4M7.6 5.2L9.4 7 7.6 8.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>',
    merged: '<circle cx="7" cy="7" r="6" fill="currentColor"/><path d="M4.4 7.2l1.9 1.9 3.3-3.8" fill="none" stroke="var(--g0)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    human: '<circle cx="7" cy="7" r="6" fill="currentColor"/><path d="M5 5l4 4M9 5l-4 4" stroke="var(--g0)" stroke-width="1.5" stroke-linecap="round"/>',
    stopped: '<circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.6 9.4l4.8-4.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  }[s];
  return `<svg class="g" viewBox="0 0 14 14" style="color:${c}">${body}</svg>`;
};
const LABEL = { queued: "Queued", running: "Running", verifying: "Closeout", awaiting: "Needs input", mq: "Merge queue", merged: "Merged", human: "Needs a person", stopped: "Stopped" };
const NAV = [["WORK", [["overview", "Overview", "/overview"], ["issues", "Issues", "/issues"], ["questions", "Questions", "/questions", "4", 1], ["notebooks", "Notebooks", ""], ["merge", "Merge queue", "/merge-queue", "3"], ["findings", "Findings", ""]]], ["MANAGE", [["runners", "Runners", ""], ["ws", "Workspace", "/merging"], ["gear", "Settings", "/agent-accounts"]]]];
const WS_NAV = [["agents","Agents"],["merging","Merging"],["repositories","Repositories"],["closeout","Closeout"],["storage","Storage"],["limits","Queue and limits"],["telemetry","Telemetry"],["issue-vms","Issue VMs"],["runner-vms","Runner VMs"]];
const SET_NAV = [["account","Your account"],["agent-accounts","Agent accounts"]];
function shell(page, crumbs, body, keys, sub, chrome) {
  const nav = NAV.map(([label, items]) => `<div class="nav-label">${label[0] + label.slice(1).toLowerCase()}</div><div class="nav">${items.map(([ic, name, href, n, hot]) => {
    const on = ic === page;
    const a = `<a class="${on ? "on" : ""}" href="${href ? "." + href + ".html" : "#"}">${icon(ic)}${name}${n ? `<span class="n ${hot ? "hot" : ""}">${n}</span>` : ""}</a>`;
    if (sub && sub.parent === ic) {
      const search = sub.search ? `<div class="search">${icon("search")}Search settings</div>` : "";
      const kids = sub.items.map(([id, lab]) => `<a class="${id === sub.current ? "on" : ""}" href="#">${lab}</a>`).join("");
      return a + `<div class="subnav">${search}${kids}</div>`;
    }
    return a;
  }).join("")}</div>`).join("");
  document.body.innerHTML = `<div class="app"><aside class="side"><div class="ws"><i>P</i>Paws · kyku</div>${nav}<div class="foot"><span class="dot"></span>2 runners online</div></aside><div class="main"><header class="top"><div class="crumbs">${crumbs}</div><div class="sp"></div><div class="search">${icon("search")}Search or jump to…<span class="sp"></span><kbd>⌘K</kbd></div></header><div class="content">${body}</div>${chrome ?? ""}<footer class="keys">${keys}</footer></div></div>`;
}

const K = (k, t) => `<span><kbd>${k}</kbd>${t}</span>`;
if (new URLSearchParams(location.search).get("theme") === "dark") document.documentElement.classList.add("dark");
```

>>>
