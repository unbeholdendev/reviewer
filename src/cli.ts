import { delimiter, join } from "node:path";
import { type Cli, CREDENTIALS_DIR } from "./env";

export type Invocation = { dir: string; work: string; id: string; schema: string; schemaFile: string; outFile: string };

type Spec = {
  home: string;
  env?: Record<string, string>;
  command(run: Invocation): string[];
  output(stdout: string, run: Invocation): Promise<unknown>;
  status: string[];
  subscribed(output: { stdout: string; stderr: string }): boolean;
  login: string[];
};

const modules = join(import.meta.dir, "../node_modules");
const PATH = [process.env.PATH, join(modules, ".bin")].filter(Boolean).join(delimiter);

export const home = (cli: Cli) => join(CREDENTIALS_DIR, cli);

const toml = JSON.stringify;
// agy prints sign-in prompts and notices before its JSON result
const lastJson = (stdout: string) => JSON.parse(stdout.slice(stdout.lastIndexOf("\n{") + 1));

export const clis: Record<Cli, Spec> = {
  codex: {
    home: "CODEX_HOME",
    command: ({ dir, work, id, schemaFile, outFile }) => [
      "codex",
      "exec",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "--ignore-rules",
      "--model",
      id,
      "--cd",
      work,
      "--config",
      'default_permissions="review"',
      "--config",
      `permissions.review.filesystem={":minimal"="read",${toml(join(modules, "@openai"))}="read",${toml(work)}="read",${toml(dir)}="read"}`,
      "--config",
      "project_doc_max_bytes=0",
      "--config",
      'web_search="disabled"',
      ...["apps", "plugins", "browser_use", "computer_use"].flatMap((f) => ["--config", `features.${f}=false`]),
      "--output-schema",
      schemaFile,
      "--output-last-message",
      outFile,
      "-",
    ],
    output: async (_, { outFile }) => JSON.parse(await Bun.file(outFile).text()),
    status: ["codex", "login", "status"],
    subscribed: ({ stderr }) => stderr.includes("Logged in using ChatGPT"),
    login: ["codex", "login", "--device-auth"],
  },
  claude: {
    home: "CLAUDE_CONFIG_DIR",
    command: ({ dir, id, schema }) => [
      "claude",
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      schema,
      "--model",
      id,
      "--tools",
      "Read,Grep,Glob",
      "--permission-mode",
      "dontAsk",
      "--add-dir",
      dir,
      "--setting-sources",
      "",
      "--settings",
      JSON.stringify({ permissions: { deny: ["Read(//proc/**)", `Read(/${CREDENTIALS_DIR}/**)`] } }),
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
    ],
    async output(stdout) {
      const result = JSON.parse(stdout);
      if (result.is_error || result.structured_output === undefined)
        throw new Error(`claude: ${result.subtype}: ${result.result ?? ""}`);
      return result.structured_output;
    },
    status: ["claude", "auth", "status"],
    subscribed: ({ stdout }) => JSON.parse(stdout).authMethod === "claude.ai",
    login: ["claude", "auth", "login", "--claudeai"],
  },
  antigravity: {
    home: "GEMINI_HOME",
    env: { AGY_ACP_FORCE_FILE_STORAGE: "1" },
    command: ({ dir, work, id, schemaFile }) => [
      "agy",
      "-p",
      `Read ${join(work, "prompt.md")} and follow it.`,
      "--output-format",
      "json",
      "--json-schema",
      schemaFile,
      "--model",
      id,
      "--add-dir",
      dir,
      "--settings",
      JSON.stringify({
        agentMode: "",
        permissions: {
          allow: [`read_file(${dir})`, `read_file(${work})`],
          deny: [
            "command(*)",
            "unsandboxed(*)",
            "write_file(*)",
            "read_url(*)",
            "execute_url(*)",
            "mcp(*)",
            "read_file(/proc)",
            `read_file(${CREDENTIALS_DIR})`,
          ],
        },
      }),
      "--disable-slash-commands",
    ],
    async output(stdout) {
      const result = lastJson(stdout);
      if (result.error || result.status === "ERROR") throw new Error(`agy: ${result.error || result.status}`);
      return typeof result.response === "string" ? JSON.parse(result.response) : result.response;
    },
    status: ["agy", "-p", "/usage", "--output-format", "json"],
    subscribed: ({ stdout }) => lastJson(stdout).status !== "ERROR",
    login: ["agy", "-p", "/usage"],
  },
};

export function environment(cli: Cli): Record<string, string> {
  const { home: variable, env } = clis[cli];
  return { PATH, HOME: process.env.HOME ?? "/", LANG: "C.UTF-8", [variable]: home(cli), ...env };
}
