import { parquetExporter } from "../../../src/plugins/builtins/parquet";

/* Why: One source for both copies while Paws still ships the export. The code moves here when the bundled copy goes. */
export default () => parquetExporter;
