import { openApi } from "../src/http-contract";
import { httpContracts } from "./http-contracts";

const document = openApi(await httpContracts());
await Bun.write(process.argv[2] ?? "openapi.json", JSON.stringify(document, null, 2) + "\n");
