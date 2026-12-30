import { join, resolve } from "node:path";
import { z } from "zod";

const cli = z.enum(["codex", "claude", "antigravity"]);
export type Cli = z.infer<typeof cli>;
export type Model = { cli: Cli; id: string; name: string };

const models = z
  .string()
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
  );

export const { FORGEJO_URL, FORGEJO_TOKEN, WEBHOOK_SECRET, REVIEW_MODELS, CREDENTIALS_DIR, CONCURRENCY } = z
  .object({
    FORGEJO_URL: z.url(),
    FORGEJO_TOKEN: z.string().min(1),
    WEBHOOK_SECRET: z.string().min(1),
    REVIEW_MODELS: models.prefault("codex/gpt-6.2-sol,claude/claude-opus-5-6,antigravity/gemini-4-neon-high"),
    CREDENTIALS_DIR: z
      .string()
      .min(1)
      .default("credentials")
      .transform((dir) => resolve(dir)),
    CONCURRENCY: z.coerce.number().int().positive().default(2),
  })
  .parse(process.env);

export async function reviewModels(): Promise<Model[]> {
  const file = join(CREDENTIALS_DIR, "models");
  try {
    const parsed = models.safeParse(await Bun.file(file).text());
    if (parsed.success) return parsed.data;
    console.log(`Using REVIEW_MODELS, ${file} is invalid: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  } catch (e) {
    const { code, message } = e as NodeJS.ErrnoException;
    if (code !== "ENOENT") console.log(`Using REVIEW_MODELS, cannot read ${file}: ${message}`);
  }
  return REVIEW_MODELS;
}
