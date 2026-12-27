import { z } from "zod";
import { RunnerLivePreviewSchema } from "./preview";

const path = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) =>
      value.startsWith("/") &&
      !value.startsWith("//") &&
      !value.includes("\\") &&
      Array.from(value).every((char) => char.charCodeAt(0) > 32 && char.charCodeAt(0) < 127),
  );

export const RunnerBrowserSchema = z.strictObject({
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  preview: RunnerLivePreviewSchema.pick({ command: true, port: true, fixtures: true }),
  paths: z
    .array(path)
    .min(1)
    .max(20)
    .refine((paths) => new Set(paths).size === paths.length),
  script: z
    .string()
    .min(1)
    .refine((script) => Buffer.byteLength(script) <= 1024 * 1024),
  viewport: z.strictObject({
    width: z.number().int().min(200).max(3840),
    height: z.number().int().min(200).max(2160),
  }),
  colorScheme: z.enum(["light", "dark"]).optional(),
  fixedTime: z.string().datetime({ offset: true }).optional(),
  disableAnimations: z.boolean().optional(),
  ignoreSelectors: z.array(z.string().min(1).max(500)).max(20).optional(),
});
export type RunnerBrowser = z.infer<typeof RunnerBrowserSchema>;
