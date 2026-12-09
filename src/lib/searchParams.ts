import { z } from "zod";

export const VaultSearchParamsSchema = z.object({
  q: z
    .union([z.string(), z.number()])
    .transform((v) => {
      const str = String(v);

      return str.trim() ? str : undefined;
    })
    .optional()
    .catch(undefined),
  type: z.enum(["image", "gif", "video"]).optional().catch(undefined),
  fav: z
    .union([z.boolean(), z.string(), z.number()])
    .transform((v) =>
      v === true || v === "true" || v === "1" || v === 1 ? true : undefined,
    )
    .optional()
    .catch(undefined),
  sort: z.enum(["used"]).optional().catch(undefined),
});

export type VaultSearchParams = z.output<typeof VaultSearchParamsSchema>;
