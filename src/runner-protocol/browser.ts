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
  on: z.enum(["base", "head"]),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  preview: RunnerLivePreviewSchema.pick({ command: true, port: true, fixtures: true }),
  setup: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        // Why: paws.yaml limits the length, in code points. A second limit here in code units would refuse valid items.
        run: z.string().regex(/^[^\0\r\n]+$/),
        timeoutSeconds: z.number().int().min(1).max(3600),
      }),
    )
    .min(1)
    .max(32)
    .optional(),
  install: RunnerLivePreviewSchema.shape.command.optional(),
  paths: z
    .array(path)
    .min(1)
    .max(20)
    .refine((paths) => new Set(paths).size === paths.length),
  scriptGzip: z
    .string()
    .min(1)
    .max(250_000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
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
