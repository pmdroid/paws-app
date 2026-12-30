import { z } from "zod";
import { webhookUrl } from "../workspace-webhooks";

export const chatServiceSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const chatUrlSchema = z.string().refine((raw) => {
  try {
    return !!webhookUrl(raw, { query: true });
  } catch {
    return false;
  }
});
export const chatSchema = z.object({ service: chatServiceSchema, url: z.string() });

const address = z.string().min(1).max(254);
export const emailSettingsSchema = z.strictObject({
  host: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/),
  port: z.int().min(1).max(65_535),
  user: z.string().min(1).max(256),
  sender: address,
  recipients: z.array(address).min(1).max(20),
});
export const emailSchema = emailSettingsSchema.extend({ password: z.string().min(1).max(512) });
