import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server.browser";
import type { OptionText } from "../../agents";
import { httpsHref } from "../format";
import { SettingsHelp } from "./settings-help";
import * as design from "./design";

function markup(node: ReactNode): string {
  return renderToStaticMarkup(<div data-design-primitive="">{node}</div>);
}

export function slot(html: string) {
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
export const filterChip = (label: string, props?: Parameters<typeof design.FilterChip>[0]) =>
  markup(<design.FilterChip {...props}>{label}</design.FilterChip>);
export const filterField = (props: Parameters<typeof design.FilterField>[0]) =>
  markup(<design.FilterField {...props} />);
export const settingsHelp = (label: string, text: string) =>
  markup(<SettingsHelp label={label} text={text} />);
export const settingsSection = (label: string, help?: string) =>
  markup(<design.SettingsSection help={help}>{label}</design.SettingsSection>);
export const settingsRow = (
  props: Omit<Parameters<typeof design.SettingsRow>[0], "children">,
  controls: string,
) => markup(<design.SettingsRow {...props}>{slot(controls)}</design.SettingsRow>);
/* Security: A plugin wrote this text, so it is drawn as plain text and its link only when it is https. */
export function optionHint(link: OptionText["link"], message?: string) {
  const href = httpsHref(link.url);
  if (!href) return message;
  return (
    <>
      {message && message + " "}
      <a href={href} target="_blank" rel="noopener noreferrer" data-option-link="">
        {link.label}
      </a>
    </>
  );
}

export function optionRow(
  { label, description, link }: OptionText,
  controls: string,
  {
    controlId,
    note,
    warning,
  }: { controlId?: string | undefined; note?: string; warning?: string } = {},
): string {
  const help = [description, note].filter(Boolean).join(" ");
  return settingsRow({ label, controlId, help, hint: optionHint(link, warning) }, controls);
}
export const settingsFold = (
  props: Omit<Parameters<typeof design.SettingsFold>[0], "children">,
  html: string,
) => markup(<design.SettingsFold {...props}>{slot(html)}</design.SettingsFold>);
export const settingsChoice = (props: Parameters<typeof design.SettingsChoice>[0]) =>
  markup(<design.SettingsChoice {...props} />);
export const saveBar = (html: string) => markup(<design.SaveBar>{slot(html)}</design.SaveBar>);
export const keyboardFooter = (props: Parameters<typeof design.KeyboardFooter>[0]) =>
  markup(<design.KeyboardFooter {...props} />);
