import { useEffect, useRef, useState } from "react";
import { mountWorkPayer } from "./work-payer";

export function ProviderBilling({ engine, provider }: { engine: string; provider: string }) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open && panel.current) mountWorkPayer(panel.current, engine, provider);
  }, [engine, provider, open]);
  return (
    <details className="provider-billing" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Sign-in and billing</summary>
      {open && (
        <div ref={panel}>
          <p role="status">Loading billing options…</p>
        </div>
      )}
    </details>
  );
}
