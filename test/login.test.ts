import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./test-env";

const loginURL = new URL("../src/login.ts", import.meta.url).href;
const deployPath = new URL("../deploy.sh", import.meta.url).pathname;
const script = `
  if (process.env.TEST_TTY) {
    Object.defineProperty(process.stdin, "isTTY", {value:true});
    Object.defineProperty(process.stdout, "isTTY", {value:true});
  }
  await import(${JSON.stringify(loginURL)});
`;

const fakes: Record<string, { home: string; status: string; signedIn: string; apiKey: string; signedOut: string }> = {
  codex: {
    home: "CODEX_HOME",
    status: "login status",
    signedIn: 'console.error("Logged in using ChatGPT")',
    apiKey: 'console.error("Logged in using an API key")',
    signedOut: 'console.error("Not logged in"); process.exit(1)',
  },
  claude: {
    home: "CLAUDE_CONFIG_DIR",
    status: "auth status",
    signedIn: 'console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }))',
    apiKey: 'console.log(JSON.stringify({ loggedIn: true, authMethod: "console" }))',
    signedOut: 'console.log(JSON.stringify({ loggedIn: false, authMethod: "none" })); process.exit(1)',
  },
  agy: {
    home: "GEMINI_HOME",
    status: "-p /usage --output-format json",
    signedIn: 'console.log(JSON.stringify({ status: "SUCCESS" }))',
    apiKey: 'console.log("Sign in required\\n" + JSON.stringify({ status: "ERROR" }))',
    signedOut: 'console.log("Sign in required\\n" + JSON.stringify({ status: "ERROR" }))',
  },
};

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "reviewer-login-test-"));
  await mkdir(join(dir, "bin"));
  for (const [name, fake] of Object.entries(fakes)) {
    await Bun.write(
      join(dir, "bin", name),
      `#!/usr/bin/env bun
const state = process.env.${fake.home} + "/state";
const args = process.argv.slice(2).join(" ");
await Bun.write(${JSON.stringify(join(dir, "calls"))}, (await Bun.file(${JSON.stringify(join(dir, "calls"))}).text().catch(() => "")) + "${name} " + args + "\\n");
if (args === ${JSON.stringify(fake.status)}) {
  const saved = await Bun.file(state).text().catch(() => "");
  if (saved === "subscription") { ${fake.signedIn} } else if (saved === "api-key") { ${fake.apiKey} } else { ${fake.signedOut} }
} else {
  console.log("Open https://example.test/${name} and paste the code:");
  const code = (await Bun.stdin.text()).split("\\n")[0];
  if (code !== "approved") { console.error("Login cancelled"); process.exit(1); }
  await Bun.write(state, "subscription");
}
`,
    );
    await chmod(join(dir, "bin", name), 0o755);
  }
  return dir;
}

async function login(dir: string, input?: string, models = process.env.REVIEW_MODELS) {
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      CREDENTIALS_DIR: join(dir, "credentials"),
      REVIEW_MODELS: models,
      TEST_TTY: input === undefined ? "" : "1",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (input !== undefined) proc.stdin.write(input);
  proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
  const calls = (
    await Bun.file(join(dir, "calls"))
      .text()
      .catch(() => "")
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  await rm(join(dir, "calls"), { force: true });
  return { stdout, stderr, code, calls };
}

const save = (dir: string, cli: string, state: string) => Bun.write(join(dir, "credentials", cli, "state"), state);

test("saved subscription sign-ins are reused without a terminal", async () => {
  const dir = await setup();
  try {
    for (const cli of ["codex", "claude", "antigravity"]) await save(dir, cli, "subscription");
    const { code, stdout, calls } = await login(dir);
    expect(code).toBe(0);
    expect(stdout).toContain("antigravity: subscription sign-in is ready.");
    expect(calls).toEqual(["codex login status", "claude auth status", "agy -p /usage --output-format json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("each missing sign-in runs its CLI's login, which is saved for the next deploy", async () => {
  const dir = await setup();
  try {
    await save(dir, "claude", "subscription");
    await save(dir, "antigravity", "subscription");
    const first = await login(dir, "approved\n");
    expect(first.code).toBe(0);
    expect(first.calls).toContain("codex login --device-auth");
    expect(first.calls).not.toContain("claude auth login --claudeai");
    expect(await Bun.file(join(dir, "credentials", "codex", "state")).text()).toBe("subscription");
    expect(first.stdout).toContain("codex: signed in.");
    const again = await login(dir);
    expect(again.code).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an API-key sign-in does not count as a subscription", async () => {
  const dir = await setup();
  try {
    await save(dir, "codex", "api-key");
    await save(dir, "claude", "api-key");
    const { code, stderr, calls } = await login(dir);
    expect(code).not.toBe(0);
    expect(stderr).toContain("codex: subscription sign-in required. Run ./deploy.sh in an interactive terminal.");
    expect(calls).toEqual(["codex login status"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a cancelled login fails", async () => {
  const dir = await setup();
  try {
    const { code, stderr } = await login(dir, "no\n");
    expect(code).not.toBe(0);
    expect(stderr).toContain("codex: no subscription sign-in after login.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only the configured CLIs are checked", async () => {
  const dir = await setup();
  try {
    await save(dir, "claude", "subscription");
    const { code, calls } = await login(dir, undefined, "claude/a,claude/b");
    expect(code).toBe(0);
    expect(calls).toEqual(["claude auth status"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CLIs in the models file are the ones checked", async () => {
  const dir = await setup();
  try {
    await save(dir, "claude", "subscription");
    await Bun.write(join(dir, "credentials", "models"), "claude/a\n");
    const { code, calls } = await login(dir);
    expect(code).toBe(0);
    expect(calls).toEqual(["claude auth status"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("deployment pulls or builds, checks login, then starts; failures never start the service", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reviewer-deploy-test-"));
  try {
    await Bun.write(join(dir, "deploy.sh"), await Bun.file(deployPath).text());
    await Bun.write(
      join(dir, "docker"),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\nif [ "$*" = "$FAIL_COMMAND" ]; then exit 17; fi\n',
    );
    await chmod(join(dir, "docker"), 0o755);
    const calls = [
      "compose pull --ignore-buildable reviewer",
      "compose build reviewer",
      "compose run --rm reviewer bun src/login.ts",
      "compose up -d",
    ];
    for (const fail of ["", calls[0]!, calls[1]!, calls[2]!]) {
      await Bun.write(join(dir, "calls"), "");
      const proc = Bun.spawn(["sh", join(dir, "deploy.sh")], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: join(dir, "calls"), FAIL_COMMAND: fail },
      });
      expect(await proc.exited).toBe(fail ? 17 : 0);
      expect((await Bun.file(join(dir, "calls")).text()).trim().split("\n")).toEqual(
        fail ? calls.slice(0, calls.indexOf(fail) + 1) : calls,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
