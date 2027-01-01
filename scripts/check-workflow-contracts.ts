import type { z } from "zod";
import type { workflowContracts } from "../src/settings";
import type { BriefTemplates, ExperimentalSettings, QueueSettings } from "../src/config";
import type { MergeSettingsView } from "../src/dashboard/src/merge-settings";

type Routes = typeof workflowContracts;
type Body<K extends keyof Routes> = z.infer<Routes[K]["responses"][200]>;
type Fits<View, Response extends View> = Response;
type Brief = BriefTemplates & { defaultTemplate: string; placeholders: string[] };
type Preview = { text: string; total: number; sections: { name: string; characters: number }[] };
export type Responses = [
  Fits<Brief, Body<"brief" | "saveBrief">>,
  Fits<Preview, Body<"preview">>,
  Fits<MergeSettingsView, Body<"merging" | "saveMerging">>,
  Fits<{ queue: QueueSettings }, Body<"queue" | "saveQueue">>,
  Fits<ExperimentalSettings, Body<"experimental" | "saveExperimental">>,
];
