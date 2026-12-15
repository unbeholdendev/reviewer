import { resolve } from "node:path";
import { z } from "zod";

const cli = z.enum(["codex", "claude", "antigravity"]);
export type Cli = z.infer<typeof cli>;
export type Model = { cli: Cli; id: string; name: string };

export const { FORGEJO_URL, FORGEJO_TOKEN, WEBHOOK_SECRET, REVIEW_MODELS, CREDENTIALS_DIR, CONCURRENCY } = z
  .object({
    FORGEJO_URL: z.url(),
    FORGEJO_TOKEN: z.string().min(1),
    WEBHOOK_SECRET: z.string().min(1),
    REVIEW_MODELS: z
      .string()
      .default("codex/gpt-6.2-sol,claude/claude-opus-5-5,antigravity/gemini-4-neon-high")
      .transform((value) => value.split(",").map((name) => name.trim()))
      .pipe(
        z
          .array(
            z
              .string()
              .regex(/^[^/]+\/[^/\s]+$/, "Expected cli/model-id")
              .transform((name, ctx): Model => {
                const [prefix = "", id = ""] = name.split("/");
                const parsed = cli.safeParse(prefix);
                if (!parsed.success) {
                  ctx.addIssue({ code: "custom", message: `Unknown CLI ${prefix}; use codex, claude or antigravity` });
                  return z.NEVER;
                }
                return { cli: parsed.data, id, name };
              }),
          )
          .min(1),
      ),
    CREDENTIALS_DIR: z
      .string()
      .min(1)
      .default("credentials")
      .transform((dir) => resolve(dir)),
    CONCURRENCY: z.coerce.number().int().positive().default(2),
  })
  .parse(process.env);
