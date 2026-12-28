# Grafana dashboards for Paws

Two dashboards for the OpenTelemetry data Paws exports (Workspace › Plugins › OpenTelemetry):

- `paws-overview.json`: item moves, merged and failed items, questions, waiting jobs and outbox, event-loop lag, job run and wait times, memory, CPU, and a log of the latest item moves.
- `paws-runner-fleet.json`: every runner side by side from the `paws_runner_host_*` gauges: a table of vCPUs, memory, and CPU, memory and root disk use, then CPU, memory, load per vCPU, root disk, network, disk I/O and memory pressure over time.
- `paws-integrations.json`: Linear and GitHub rate limits, GitHub and Linear call times, runner API requests by status and route, outbox wait and delivery, and database transactions.

Metrics are read from Prometheus. Item moves are read from Loki as `paws.item.transition` log events.

## Run a Grafana stack next to Paws

The all-in-one `grafana/otel-lgtm` image has Grafana, Prometheus, Loki, Tempo and an OTLP collector. Paws sends counters as deltas, so start Prometheus with delta support:

```sh
docker run -d --name grafana-lgtm --restart unless-stopped \
  -e PROMETHEUS_EXTRA_ARGS=--enable-feature=otlp-deltatocumulative \
  -e GF_AUTH_ANONYMOUS_ENABLED=false \
  -e GF_SECURITY_ADMIN_PASSWORD="<choose one>" \
  -v grafana-lgtm:/data \
  -p 127.0.0.1:4317:4317 -p 127.0.0.1:4318:4318 -p 127.0.0.1:3000:3000 \
  grafana/otel-lgtm:0.40.0
```

The OTLP ports listen only on the local machine. Publish port 3000 only on an address you trust, such as a Tailscale address.

## Runner machine metrics

A runner with the node exporter sends its CPU, memory, root disk, load, network, disk I/O and memory pressure to Paws every 30 seconds. The runner package installs the node exporter and binds it to `127.0.0.1`. Paws exports the values with its own metrics once the OpenTelemetry plugin sends metrics, as `paws_runner_host_*` gauges with a `runner` label, so Prometheus needs no extra configuration.

## Connect Paws

[Install the OpenTelemetry plugin](../../docs/plugins.md#install-a-plugin), `@pmdroid/paws-plugin-opentelemetry`, and restart Paws. Then open Workspace › Plugins › OpenTelemetry in the dashboard, turn on **Send data**, set the address to `http://127.0.0.1:4318`, leave the header empty, select **Send test** and save.

## Import the dashboards

In Grafana, open Dashboards › New › Import, upload a JSON file, and pick your Prometheus and Loki data sources.
