import { useEffect, useRef } from "react";
import { FilterField } from "./design";

export function focusFilterOnSlash(input: HTMLInputElement) {
  const document = input.ownerDocument;
  const Element = document.defaultView?.Element;
  const keydown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      !Element ||
      !(event.target instanceof Element) ||
      event.target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"]',
      ) ||
      document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ||
      input.disabled ||
      input.getClientRects().length === 0
    )
      return;
    event.preventDefault();
    input.focus();
  };
  document.addEventListener("keydown", keydown);
  return () => document.removeEventListener("keydown", keydown);
}

export function InteractiveFilterField(props: Parameters<typeof FilterField>[0]) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (field.current) return focusFilterOnSlash(field.current);
  }, []);
  return <FilterField {...props} inputRef={field} />;
}
