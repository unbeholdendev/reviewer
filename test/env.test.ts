import { expect, test } from "bun:test";
import "./harness";

function start(change: Record<string, string | undefined>) {
  const env = { ...process.env, ...change };
  for (const name in change) if (change[name] === undefined) delete env[name];
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["bun", "-e", 'import { REVIEW_MODELS } from "./src/env"; console.log(JSON.stringify(REVIEW_MODELS));'],
    { env },
  );
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

test("startup succeeds with a full env", () => {
  expect(start({}).exitCode).toBe(0);
});

test("startup fails naming every missing env variable", () => {
  const { exitCode, stderr } = start({ FORGEJO_TOKEN: undefined });
  expect(exitCode).not.toBe(0);
  expect(stderr).toContain("FORGEJO_TOKEN");
});

test("the default models are Codex, then Claude, then Antigravity", () => {
  const { exitCode, stdout } = start({ REVIEW_MODELS: undefined });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout)).toEqual([
    { cli: "codex", id: "gpt-6.2-sol", name: "codex/gpt-6.2-sol" },
    { cli: "claude", id: "claude-opus-5-5", name: "claude/claude-opus-5-5" },
    { cli: "antigravity", id: "gemini-4-neon-high", name: "antigravity/gemini-4-neon-high" },
  ]);
});

test("models are cli/model-id pairs from a known CLI", () => {
  expect(JSON.parse(start({ REVIEW_MODELS: " claude/claude-opus-5-5 " }).stdout)).toEqual([
    { cli: "claude", id: "claude-opus-5-5", name: "claude/claude-opus-5-5" },
  ]);
  for (const REVIEW_MODELS of ["gpt-5.4", "codex/", "openai/gpt-6.2-sol", "codex/a,", "codex/a/b", ""]) {
    const { exitCode, stderr } = start({ REVIEW_MODELS });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("REVIEW_MODELS");
  }
  expect(start({ CREDENTIALS_DIR: "" }).exitCode).not.toBe(0);
});

test("startup fails on a CONCURRENCY that is not a positive whole number", () => {
  for (const CONCURRENCY of ["abc", "0", "1.5"]) {
    const { exitCode, stderr } = start({ CONCURRENCY });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("CONCURRENCY");
  }
});
