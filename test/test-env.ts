import { tmpdir } from "node:os";
import { join } from "node:path";

export const secret = "test-secret";

Object.assign(process.env, {
  FORGEJO_URL: "http://forgejo.test",
  FORGEJO_TOKEN: "forgejo-token",
  WEBHOOK_SECRET: secret,
  REVIEW_MODELS: "codex/test-codex,claude/test-claude,antigravity/test-agy",
  CREDENTIALS_DIR: join(tmpdir(), `reviewer-credentials-test-${crypto.randomUUID()}`),
});
