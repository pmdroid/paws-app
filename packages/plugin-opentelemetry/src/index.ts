import { createOpenTelemetryExporter } from "../../../src/plugins/builtins/opentelemetry";

/* Why: One source for both copies while Paws still ships the export. The code moves here when the bundled copy goes. */
export default () => createOpenTelemetryExporter();
