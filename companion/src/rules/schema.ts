import { z } from "zod";

export const BannerRuleSchema = z.object({
  family: z.string().min(1),
  version: z.string().min(1),
  priority: z.number().int().nonnegative().default(100),
  detect: z.object({
    selectors: z.array(z.string()).default([]),
    globals: z.array(z.string()).default([]),
  }),
  rejectAllSelectors: z.array(z.string()).default([]),
  openSettingsSelectors: z.array(z.string()).default([]),
  toggles: z
    .object({
      containerSelector: z.string(),
      toggleSelector: z.string(),
      labelSelector: z.string().optional(),
      defaultPolarity: z.enum(["OPT_IN", "OPT_OUT"]).default("OPT_IN"),
      lockedPatterns: z.array(z.string()).default(["strictly necessary", "always active", "essential"]),
    })
    .optional(),
  legitimateInterest: z
    .object({
      tabSelectors: z.array(z.string()).default([]),
      objectAllSelectors: z.array(z.string()).default([]),
      toggleSelector: z.string().optional(),
    })
    .optional(),
  saveSelectors: z.array(z.string()).default([]),
  reopenSelectors: z.array(z.string()).default([]),
  cookieWallSelectors: z.array(z.string()).default([]),
  verify: z
    .object({
      cmpApi: z.enum(["onetrust", "cookiebot", "didomi", "tcf"]).optional(),
      cookieName: z.string().optional(),
      rejectIndicatorRegex: z.string().optional(),
    })
    .optional(),
});

export type BannerRule = z.infer<typeof BannerRuleSchema>;
