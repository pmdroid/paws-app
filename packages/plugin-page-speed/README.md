# Page speed

Page speed is an optional Paws check plugin. Build the package with `bun src/index.ts plugin build packages/plugin-page-speed` from the Paws checkout and install it through Workspace › Plugins. A runner with the browser check capability is required.

Set the app's start command and port in `.agents/paws.yaml` on main:

```yaml
browser_check:
  command: bun run start
  port: 3000
```

Add a check in `.agents/closeout.yaml` on main:

```yaml
items:
  - id: page-speed
    kind: page-speed
    gate: beforePR
    config:
      paths: ["/", "/reports"]
      scriptGrowthPercent: 10
      scriptGrowthBytes: 50000
```

Its configuration accepts:

- `paths`: one to sixteen internal page paths. The plugin visits every page five times on the base and five times on the change.
- `scriptGrowthPercent`: permitted percentage growth in script bytes (default 10).
- `scriptGrowthBytes`: permitted absolute growth in script bytes (default 50,000).

Use a start command that serves a production build. Development-server sizes are not representative. Use pages that do not require a sign-in. The browser measures encoded external resource body bytes and resource requests, largest contentful paint and main-thread blocking time. Inline scripts or dynamically loaded resources outside the measurement window are not measured. Cross-origin measurements with inaccessible sizes and incomplete visits block the check rather than reporting zero.

Only when script bytes exceed both thresholds does the check send work back. Timing results are informational, marked not reliable if they vary substantially. A newly added page has no base comparison. The report includes the median values, affected paths and the files that grew most. A person can accept an intentional increase using Closeout's existing bypass.
