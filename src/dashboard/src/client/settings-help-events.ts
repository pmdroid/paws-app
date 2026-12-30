export function installSettingsHelp() {
  let position: DOMRect | null = null;
  let pinned: HTMLElement | null = null;
  const triggerFor = (event: Event) =>
    event.target instanceof Element ? event.target.closest<HTMLElement>(".ds-help-trigger") : null;
  const close = () => {
    document.querySelector<HTMLElement>(".ds-help-tip:popover-open")?.hidePopover();
    pinned = null;
    position = null;
  };
  const show = (trigger: HTMLElement) => {
    const popup = trigger.parentElement?.querySelector<HTMLElement>(".ds-help-tip");
    if (!popup || popup.matches(":popover-open")) return;
    pinned = null;
    popup.showPopover();
    const anchor = trigger.getBoundingClientRect();
    position = anchor;
    const { width, height } = popup.getBoundingClientRect();
    const above = anchor.top >= height + 8;
    popup.style.left = Math.max(8, Math.min(anchor.right - width, innerWidth - width - 8)) + "px";
    popup.style.top =
      (above ? anchor.top - height : Math.min(anchor.bottom, innerHeight - height - 8)) + "px";
  };
  document.addEventListener("pointerover", (event) => {
    const trigger = triggerFor(event);
    if (trigger && event.pointerType === "mouse") show(trigger);
  });
  document.addEventListener("pointerout", (event) => {
    const help = event.target instanceof Element && event.target.closest(".ds-help");
    if (
      !help ||
      event.pointerType !== "mouse" ||
      (event.relatedTarget instanceof Node && help.contains(event.relatedTarget))
    )
      return;
    if (!help.querySelector(":focus-visible") && !help.contains(pinned)) close();
  });
  document.addEventListener("focusin", (event) => {
    const trigger = triggerFor(event);
    if (trigger?.matches(":focus-visible")) show(trigger);
  });
  document.addEventListener("focusout", (event) => {
    if (triggerFor(event)) close();
  });
  document.addEventListener("click", (event) => {
    const trigger = triggerFor(event);
    if (!trigger) return;
    if (trigger === pinned && trigger.parentElement?.querySelector(":popover-open")) return close();
    show(trigger);
    pinned = trigger;
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !document.querySelector(".ds-help-tip:popover-open")) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    },
    true,
  );
  window.addEventListener("resize", close);
  document.addEventListener(
    "scroll",
    (event) => {
      if (!position || (event.target instanceof Element && event.target.closest(".ds-help-tip")))
        return;
      // Why: Scroll into view can deliver its event after focus or hover has opened the tip.
      const anchor = document
        .querySelector(".ds-help:has(.ds-help-tip:popover-open) .ds-help-trigger")
        ?.getBoundingClientRect();
      if (!anchor || anchor.top !== position.top || anchor.right !== position.right) close();
    },
    true,
  );
}
