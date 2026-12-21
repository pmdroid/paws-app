import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { errorBanner, setupStep } from "./page-states";
import { renderBanner, renderPending, type RenderModel } from "./render-model";

function parse(html: string) {
  const { document } = new Window();
  document.body.innerHTML = html;
  return document.body;
}

const failed = {
  route: { view: "mergeQueue" },
  phase: "error",
  error: "The response was not what the dashboard expected",
} as RenderModel;

test("a page that never loaded shows one line with Retry and no second banner", () => {
  const page = parse(renderBanner(failed) + renderPending(failed));
  const alerts = page.querySelectorAll('[role="alert"]');
  expect(alerts).toHaveLength(1);
  expect(alerts[0]!.querySelector("span")?.textContent).toBe(
    "Merge queue did not load. The response was not what the dashboard expected.",
  );
  expect(alerts[0]!.querySelector("button")?.getAttribute("data-action")).toBe("refresh");
});

test("a page that stops refreshing says that it shows the last loaded page", () => {
  const banner = parse(
    renderBanner({ ...failed, mergeQueue: { entries: [] } } as unknown as RenderModel),
  );
  expect(banner.querySelector("b")?.textContent).toBe("Merge queue did not refresh.");
  expect(banner.textContent).toContain("Showing the last loaded page.");
});

test("an error is escaped and has no Retry unless one is given", () => {
  const banner = parse(errorBanner("Sign-in failed.", "<img src=x>"));
  expect(banner.querySelector("img, button")).toBeNull();
  expect(banner.textContent).toContain("<img src=x>");
});

test("a setup step says its state in words as well as by glyph", () => {
  const step = parse(setupStep({ state: "next", title: "Connect the GitHub App" }));
  expect(step.querySelector("li")?.getAttribute("aria-current")).toBe("step");
  expect(step.querySelector(".sr-only")?.textContent).toBe("Next");
  expect(step.querySelector(".ds-glyph-awaiting")).not.toBeNull();
});
