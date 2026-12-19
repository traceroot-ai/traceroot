import { z } from "zod";

export const alertChannelsSchema = z
  .strictObject({
    slack: z.boolean(),
    email: z
      .string()
      .trim()
      .max(254)
      .pipe(z.email({ error: "Enter a valid recipient email address." }))
      .nullable(),
  })
  .refine(
    ({ slack, email }) => slack || email !== null,
    "Select at least one notification channel.",
  );

export type AlertChannels = z.infer<typeof alertChannelsSchema>;
