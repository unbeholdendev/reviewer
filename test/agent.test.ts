import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./test-env";

const root = await realpath(await mkdtemp(join(tmpdir(), "reviewer-agent-test-")));
const bin = join(root, "bin");
const dir = join(root, "checkout");
const credentials = process.env.CREDENTIALS_DIR ?? "";
const modelsFile = join(credentials, "models");
const checkout = { dir, diff: "the diff", log: "the commits", rules: "base rules", incremental: true };
await mkdir(dir);
await mkdir(bin);
for (const name of ["codex", "claude", "agy"]) {
  await Bun.write(
    join(bin, name),
    `#!/usr/bin/env bun
const root = ${JSON.stringify(root)};
const name = ${JSON.stringify(name)};
const args = process.argv.slice(2);
const stdin = await Bun.stdin.text();
const calls = (await Bun.file(root + "/calls.json").json().catch(() => []));
const index = calls.filter((c) => c.name === name).length;
calls.push({ name, args, cwd: process.cwd(), env: process.env, stdin });
await Bun.write(root + "/calls.json", JSON.stringify(calls));
const steps = (await Bun.file(root + "/plan.json").json())[name] ?? [{ code: 1 }];
const step = steps[Math.min(index, steps.length - 1)];
if (step.models) await Bun.write(${JSON.stringify(modelsFile)}, step.models);
if (step.hang) await new Promise(() => {});
if (name === "codex" && step.output !== undefined)
  await Bun.write(args[args.indexOf("--output-last-message") + 1], typeof step.output === "string" ? step.output : JSON.stringify(step.output));
if (name === "claude") console.log(JSON.stringify({ is_error: !!step.error, subtype: "success", result: step.error, structured_output: step.output }));
if (name === "agy") console.log("Some notice\\n" + JSON.stringify({ status: step.error ? "ERROR" : "SUCCESS", error: step.error ?? "", response: JSON.stringify(step.output) }));
process.exit(step.code ?? 0);
`,
  );
  await chmod(join(bin, name), 0o755);
}
process.env.PATH = `${bin}:${process.env.PATH}`;
const { agent } = await import("../src/agent");

type Call = { name: string; args: string[]; cwd: string; env: Record<string, string>; stdin: string };
type Step = { output?: unknown; code?: number; error?: string; hang?: boolean; models?: string };
const plan = (steps: Record<string, Step[]>) => Bun.write(join(root, "plan.json"), JSON.stringify(steps));
const calls = async (): Promise<Call[]> => Bun.file(join(root, "calls.json")).json();
const reply = () => agent.reply(checkout, "Why?", undefined, [], "bot");
const review = { summary: "Fine.", recommendation: "looks-good" as const, comments: [], addressed: [] };

beforeEach(() => Bun.write(join(root, "calls.json"), "[]"));
afterEach(() => rm(modelsFile, { recursive: true, force: true }));
afterAll(() => Promise.all([root, credentials].map((path) => rm(path, { recursive: true, force: true }))));

test("the first model answers, outside the checkout and without the server's secrets", async () => {
  await plan({ codex: [{ output: { body: "Because." } }] });
  expect(await reply()).toEqual({ body: "Because.", model: "codex/test-codex" });
  const [call, ...rest] = await calls();
  expect(rest).toEqual([]);
  expect(call?.cwd).not.toBe(dir);
  expect(call?.args).toContain("test-codex");
  expect(call?.args.join(" ")).toContain(`${JSON.stringify(dir)}="read"`);
  expect(call?.stdin).toContain(`checkout is at ${dir}`);
  expect(call?.stdin).toContain("Why?");
  expect(call?.env.CODEX_HOME).toBe(join(credentials, "codex"));
  expect(call?.env.HOME).toBe(call?.env.CODEX_HOME);
  expect(JSON.stringify(call?.env)).not.toContain(process.env.FORGEJO_TOKEN!);
});

test("a failing model falls back to the next, which labels the answer", async () => {
  await plan({ codex: [{ code: 1 }], claude: [{ output: review }] });
  const signal = new AbortController().signal;
  expect(await agent.review(checkout, false, [], [], signal)).toEqual({ ...review, model: "claude/test-claude" });
  const claude = (await calls()).find((c) => c.name === "claude");
  expect(claude?.args.slice(claude.args.indexOf("--add-dir"), claude.args.indexOf("--add-dir") + 2)).toEqual([
    "--add-dir",
    dir,
  ]);
  expect(claude?.env.CLAUDE_CONFIG_DIR).toEndWith("/claude");
});

test("Antigravity reads its prompt from a file and its result after notices", async () => {
  await plan({ codex: [{ code: 1 }], claude: [{ error: "rate limited" }], agy: [{ output: { body: "From agy." } }] });
  expect(await reply()).toEqual({ body: "From agy.", model: "antigravity/test-agy" });
  const agy = (await calls()).find((c) => c.name === "agy");
  expect(agy?.args[1]).toBe(`Read ${join(agy?.cwd ?? "", "prompt.md")} and follow it.`);
  expect(agy?.env.GEMINI_HOME).toEndWith("/antigravity");
  expect(agy?.env.HOME).toBe(agy?.env.GEMINI_HOME);
});

test("invalid output is retried once on the same model before falling back", async () => {
  await plan({ codex: [{ output: "not JSON" }, { output: { body: "Recovered." } }] });
  expect(await reply()).toEqual({ body: "Recovered.", model: "codex/test-codex" });
  await plan({ codex: [{ output: { body: 42 } }], claude: [{ output: { body: "Claude." } }] });
  await Bun.write(join(root, "calls.json"), "[]");
  expect(await reply()).toEqual({ body: "Claude.", model: "claude/test-claude" });
  expect((await calls()).map((c) => c.name)).toEqual(["codex", "codex", "claude"]);
});

test("when every model fails, the error names each", async () => {
  await plan({ codex: [{ code: 2 }], claude: [{ error: "limit" }], agy: [{ error: "signed out" }] });
  const error = await reply().catch((e: Error) => e);
  expect(String(error)).toContain("codex/test-codex: exited 2");
  expect(String(error)).toContain("claude/test-claude: claude: success: limit");
  expect(String(error)).toContain("antigravity/test-agy: agy: signed out");
});

test("cancellation kills the running CLI and tries no other model", async () => {
  await plan({ codex: [{ hang: true }], claude: [{ output: review }] });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  await expect(agent.review(checkout, false, [], [], controller.signal)).rejects.toThrow();
  expect((await calls()).map((c) => c.name)).toEqual(["codex"]);
});

test("the ten-minute limit stops a CLI and moves to the next model", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(200));
  try {
    await plan({ codex: [{ hang: true }], claude: [{ output: { body: "Claude." } }] });
    expect(await reply()).toEqual({ body: "Claude.", model: "claude/test-claude" });
    expect(timer).toHaveBeenCalledWith(10 * 60_000);
  } finally {
    timer.mockRestore();
  }
});

test("an already cancelled review never starts a CLI", async () => {
  await plan({ codex: [{ output: review }] });
  await expect(agent.review(checkout, false, [], [], AbortSignal.abort())).rejects.toThrow();
  expect(await calls()).toEqual([]);
});

test("review and reply prompts are built exactly", async () => {
  const instructions = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();
  const [reviewInstructions, replyInstructions] = await Promise.all([instructions("review"), instructions("reply")]);
  const conversation = [{ user: "alice", body: "author context", at: "now", path: "a.ts", line: 3 }];
  const open = {
    id: 7,
    review: 1,
    user: "bot",
    path: "a.ts",
    line: 3,
    side: "RIGHT" as const,
    body: "Open.",
    resolved: false,
    at: "now",
  };
  const note = '- {"user":"alice","path":"a.ts","line":3,"body":"author context"}';
  await plan({
    codex: [{ output: review }, { output: review }, { output: { body: "B." } }, { output: { body: "B." } }],
  });
  const signal = new AbortController().signal;
  await agent.review(checkout, true, [open], conversation, signal);
  await agent.review({ ...checkout, rules: "", incremental: false }, false, [], [], signal);
  await agent.reply(checkout, "Why?", [open], conversation, "bot");
  await agent.reply({ ...checkout, rules: "" }, "Why?", undefined, [], "bot");
  const expected = [
    `${reviewInstructions}\n## Repository rules\n\nbase rules\n\n## Conversation\n\n${note}\n\n## Your open comments\n\n- {"id":7,"path":"a.ts","line":3,"side":"RIGHT","body":"Open."}\n\n## Commits\n\nthe commits\n\n## Diff (new commits only, large PR)\n\nthe diff`,
    `${reviewInstructions}\n## Repository rules\n\nNone.\n\n## Conversation\n\n\n\n## Your open comments\n\nNone.\n\n## Commits\n\nthe commits\n\n## Diff\n\nthe diff`,
    `${replyInstructions}\nYou are @bot. Comments by \`bot\` are yours.\n\n## Repository rules\n\nbase rules\n\n## Conversation\n\n${note}\n\n## Commits\n\nthe commits\n\n## Diff\n\nthe diff\n\n## Thread on \`a.ts:3\`\n\n- {"user":"bot","body":"Open."}\n\n## Comment\n\nWhy?`,
    `${replyInstructions}\nYou are @bot. Comments by \`bot\` are yours.\n\n## Repository rules\n\nNone.\n\n## Conversation\n\n\n\n## Commits\n\nthe commits\n\n## Diff\n\nthe diff\n\n## Comment\n\nWhy?`,
  ];
  const prompts = (await calls()).map(({ stdin }) =>
    stdin.slice(stdin.indexOf("Change nothing.\n\n") + 17, stdin.lastIndexOf("\n\nReturn only a JSON object")),
  );
  expect(prompts).toEqual(expected);
});

test("the models file overrides REVIEW_MODELS from the next call until it is removed", async () => {
  await plan({ codex: [{ output: { body: "Codex." } }], claude: [{ output: { body: "Claude." } }] });
  await Bun.write(modelsFile, "claude/override\n");
  expect(await reply()).toEqual({ body: "Claude.", model: "claude/override" });
  await Bun.write(modelsFile, "codex/changed,claude/override\n");
  expect(await reply()).toEqual({ body: "Codex.", model: "codex/changed" });
  await Bun.write(modelsFile, "claude/override");
  const signal = new AbortController().signal;
  await plan({ claude: [{ output: review }] });
  expect(await agent.review(checkout, false, [], [], signal)).toEqual({ ...review, model: "claude/override" });
  await rm(modelsFile);
  await plan({ codex: [{ output: { body: "Codex." } }] });
  const log = spyOn(console, "log");
  try {
    expect(await reply()).toEqual({ body: "Codex.", model: "codex/test-codex" });
    expect(log.mock.calls.join("\n")).not.toContain(modelsFile);
  } finally {
    log.mockRestore();
  }
});

test("an invalid, empty or unreadable models file logs why and falls back to REVIEW_MODELS", async () => {
  await plan({ codex: [{ output: { body: "Codex." } }] });
  const cases = [
    [() => Bun.write(modelsFile, "openai/gpt\n"), "Unknown CLI openai"],
    [() => Bun.write(modelsFile, ""), "Expected cli/model-id"],
    [() => mkdir(modelsFile, { recursive: true }), "Directories cannot be read"],
  ] as const;
  for (const [write, reason] of cases) {
    await rm(modelsFile, { recursive: true, force: true });
    await write();
    const log = spyOn(console, "log");
    try {
      expect(await reply()).toEqual({ body: "Codex.", model: "codex/test-codex" });
      const lines = log.mock.calls.map(String).filter((line) => line.includes(modelsFile));
      expect(lines).toEqual([expect.stringContaining(reason)]);
      expect(lines[0]).not.toContain("\n");
    } finally {
      log.mockRestore();
    }
  }
});

test("a running job keeps its list when the models file changes", async () => {
  await Bun.write(modelsFile, "codex/first,claude/second");
  await plan({ codex: [{ code: 1, models: "antigravity/later" }], claude: [{ output: { body: "Claude." } }] });
  expect(await reply()).toEqual({ body: "Claude.", model: "claude/second" });
  expect(await Bun.file(modelsFile).text()).toBe("antigravity/later");
});
