import * as React from "react";

import { cn } from "./utils";

function Card({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="card"
      className={cn(
        "group/card rounded-base flex flex-col border gap-(--card-spacing) py-(--card-spacing) border-border bg-secondary-background text-foreground font-base [--card-spacing:--spacing(6)]",
        className,
      )}
      {...props}
    />
  );
}

export { Card };
