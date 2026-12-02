import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import * as design from "./design";

function markup(node: ReactNode): string {
  return renderToStaticMarkup(<div data-design-primitive="">{node}</div>);
}

function slot(html: string) {
  return <div className="ds-markup-slot" dangerouslySetInnerHTML={{ __html: html }} />;
}

export const statusGlyph = (props: Parameters<typeof design.StatusGlyph>[0]) =>
  markup(<design.StatusGlyph {...props} />);
export const gridRow = (props: Parameters<typeof design.GridRow>[0], html: string) =>
  markup(<design.GridRow {...props}>{slot(html)}</design.GridRow>);
export const groupHeader = (props: Parameters<typeof design.GroupHeader>[0]) =>
  markup(<design.GroupHeader {...props} />);
export const toolbar = (title: string, tabs: string, filters: string, summary = "") =>
  markup(
    <design.Toolbar
      title={title}
      tabs={tabs && slot(tabs)}
      filters={slot(filters)}
      summary={summary && slot(summary)}
    />,
  );
export const filterTab = (props: Parameters<typeof design.FilterTab>[0]) =>
  markup(<design.FilterTab {...props} />);
export const filterChip = (label: string) => markup(<design.FilterChip>{label}</design.FilterChip>);
export const filterField = (props: Parameters<typeof design.FilterField>[0]) =>
  markup(<design.FilterField {...props} />);
export const settingsSection = (label: string) =>
  markup(<design.SettingsSection>{label}</design.SettingsSection>);
export const settingsRow = (
  props: Omit<Parameters<typeof design.SettingsRow>[0], "children">,
  controls: string,
) => markup(<design.SettingsRow {...props}>{slot(controls)}</design.SettingsRow>);
export const settingsFold = (label: string, value: string, html: string) =>
  markup(
    <design.SettingsFold label={label} value={value}>
      {slot(html)}
    </design.SettingsFold>,
  );
export const settingsChoice = (props: Parameters<typeof design.SettingsChoice>[0]) =>
  markup(<design.SettingsChoice {...props} />);
export const saveBar = (html: string) => markup(<design.SaveBar>{slot(html)}</design.SaveBar>);
export const keyboardFooter = (props: Parameters<typeof design.KeyboardFooter>[0]) =>
  markup(<design.KeyboardFooter {...props} />);
