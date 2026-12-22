import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { clis, environment } from "./cli";
import { type Model, reviewModels } from "./env";
import { type Agent, type Note, Reply, Review } from "./types";

const prompt = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();
const [reviewInstructions, replyInstructions] = await Promise.all([prompt("review"), prompt("reply")]);

async function run<T>(
  dir: string,
  prompt: string,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<T & { model: string }> {
  dir = await realpath(dir);
  const text = `You are a code review assistant. The pull request's checkout is at ${dir}; read its files by absolute path. Change nothing.\n\n${prompt}\n\nReturn only a JSON object matching the given schema.`;
  const failures: string[] = [];
  for (const model of await reviewModels()) {
    try {
      return { ...(await attempt(model, dir, text, schema, signal)), model: model.name };
    } catch (e) {
      signal?.throwIfAborted();
      const reason = e instanceof Error ? e.message : String(e);
      console.log(`${model.name} failed: ${reason}`);
      failures.push(`${model.name}: ${reason}`);
    }
  }
  throw new Error(`Every model failed:\n${failures.join("\n")}`);
}

async function attempt<T>(model: Model, dir: string, prompt: string, schema: z.ZodType<T>, signal?: AbortSignal) {
  for (let retry = false; ; retry = true) {
    const start = Date.now();
    const output = await invoke(model, dir, prompt, schema, signal).catch((e) => {
      if (e instanceof SyntaxError) return e.message;
      throw e;
    });
    const parsed = schema.safeParse(output);
    if (parsed.success) {
      console.log(`${model.name} done in ${Date.now() - start}ms`);
      return parsed.data;
    }
    if (retry) throw new Error(`no valid output: ${JSON.stringify(output)}`);
    console.log(`${model.name} gave no valid output, retrying`);
  }
}

async function invoke(model: Model, dir: string, prompt: string, schema: z.ZodType, signal?: AbortSignal) {
  const spec = clis[model.cli];
  const work = await realpath(await mkdtemp(join(tmpdir(), "reviewer-")));
  try {
    const invocation = {
      dir,
      work,
      id: model.id,
      schema: JSON.stringify(z.toJSONSchema(schema, { target: "draft-7" })),
      schemaFile: join(work, "schema.json"),
      outFile: join(work, "output.json"),
    };
    await Promise.all([
      Bun.write(invocation.schemaFile, invocation.schema),
      Bun.write(join(work, "prompt.md"), prompt),
    ]);
    const cancellation = AbortSignal.any([AbortSignal.timeout(10 * 60_000), ...(signal ? [signal] : [])]);
    console.log(`${model.name} started in ${dir}, prompt ${prompt.length} chars`);
    const child = Bun.spawn(spec.command(invocation), {
      cwd: work,
      env: environment(model.cli),
      stdin: new Blob([prompt]),
      stdout: "pipe",
      stderr: "pipe",
      signal: cancellation,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    cancellation.throwIfAborted();
    if (code !== 0) throw new Error(`exited ${code}: ${(stderr || stdout).trim().slice(-2000)}`);
    return await spec.output(stdout, invocation);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const notes = (conversation: Note[]) =>
  conversation.map(({ user, path, line, body }) => `- ${JSON.stringify({ user, path, line, body })}`).join("\n");

const sections = (...parts: string[][]) => parts.map(([heading, body]) => `## ${heading}\n\n${body}`).join("\n\n");

export const agent: Agent = {
  review({ dir, diff, log, rules, incremental }, large, open, conversation, signal) {
    const comments = open
      .map((c) => `- ${JSON.stringify({ id: c.id, path: c.path, line: c.line, side: c.side, body: c.body })}`)
      .join("\n");
    const heading = [incremental && "new commits only", large && "large PR"].filter(Boolean).join(", ");
    const context = sections(
      ["Repository rules", rules || "None."],
      ["Conversation", notes(conversation)],
      ["Your open comments", comments || "None."],
      ["Commits", log],
      [`Diff${heading && ` (${heading})`}`, diff],
    );
    return run(dir, `${reviewInstructions}\n${context}`, Review, signal);
  },
  reply({ dir, diff, log, rules }, comment, thread, conversation, login) {
    const history = thread
      ? [
          [
            `Thread on \`${thread[0].path}:${thread[0].line}\``,
            thread.map((c) => `- ${JSON.stringify({ user: c.user, body: c.body })}`).join("\n"),
          ],
        ]
      : [];
    const context = sections(
      ["Repository rules", rules || "None."],
      ["Conversation", notes(conversation)],
      ["Commits", log],
      ["Diff", diff],
      ...history,
      ["Comment", comment],
    );
    return run(
      dir,
      `${replyInstructions}\nYou are @${login}. Comments by \`${login}\` are yours.\n\n${context}`,
      Reply,
    );
  },
};
