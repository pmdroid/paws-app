import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import { GridRow, StatusGlyph } from "./design-row";

export const statusGlyph = (props: Parameters<typeof StatusGlyph>[0]) =>
  renderToStaticMarkup(
    createElement("span", { "data-design-primitive": "" }, createElement(StatusGlyph, props)),
  );

export const gridRow = (props: Parameters<typeof GridRow>[0], html: string) =>
  renderToStaticMarkup(
    createElement(
      "div",
      { "data-design-primitive": "" },
      createElement(
        GridRow,
        props,
        createElement("div", {
          className: "ds-markup-slot",
          dangerouslySetInnerHTML: { __html: html },
        }),
      ),
    ),
  );
