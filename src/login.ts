import { mkdir } from "node:fs/promises";
import { clis, environment, home } from "./cli";
import { type Cli, reviewModels } from "./env";

async function subscribed(cli: Cli) {
  const child = Bun.spawn(clis[cli].status, { env: environment(cli), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  try {
    return code === 0 && clis[cli].subscribed({ stdout, stderr });
  } catch {
    return false;
  }
}

async function main() {
  for (const cli of new Set((await reviewModels()).map((model) => model.cli))) {
    await mkdir(home(cli), { recursive: true, mode: 0o700 });
    if (await subscribed(cli)) {
      console.log(`${cli}: subscription sign-in is ready.`);
      continue;
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error(`${cli}: subscription sign-in required. Run ./deploy.sh in an interactive terminal.`);
    console.log(`${cli}: sign in with your subscription account.`);
    await Bun.spawn(clis[cli].login, { env: environment(cli), stdio: ["inherit", "inherit", "inherit"] }).exited;
    if (!(await subscribed(cli))) throw new Error(`${cli}: no subscription sign-in after login.`);
    console.log(`${cli}: signed in.`);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
