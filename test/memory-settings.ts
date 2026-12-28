import { join } from "node:path";
import { useMemorySettingsByDefault } from "../src/config";

useMemorySettingsByDefault();
// Why: Work needs the agents that a paws.yaml names. A test about that file writes its own.
process.env.PAWS_YAML_PATH = join(import.meta.dir, "fixtures", "paws.yaml");
