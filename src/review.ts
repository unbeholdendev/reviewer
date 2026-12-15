import { anchorable, changedLines, skipped, withoutSkipped } from "./diff";
import {
  type Adapters,
  type BotComment,
  type Comment,
  type Forgejo,
  type Note,
  type PR,
  type Pull,
  position,
  type Thread,
} from "./types";

const largePR = 3000;
const reviewFooter = /<!-- reviewer:sha=(\w+)(?:;fixed=(\d+(?:,\d+)*))? -->$/;

export async function review(
  adapters: Adapters,
  pr: PR,
  pull: Pull,
  pushed: boolean,
  signal: AbortSignal,
  comment?: number,
) {
  if (signal.aborted) return;
  try {
    await run(adapters, pr, pull, pushed, signal, comment);
  } catch (e) {
    if (signal.aborted) throw e;
    try {
      await adapters.forgejo.comment(pr, `The review failed. Retry with \`@${adapters.forgejo.login} review again\`.`);
    } catch (c) {
      console.log("failure comment failed:", c);
    }
    throw e;
  }
}

async function run(
  { forgejo, git, agent }: Adapters,
  pr: PR,
  { base, head, description }: Pull,
  pushed: boolean,
  signal: AbortSignal,
  comment?: number,
) {
  try {
    await (comment ? forgejo.reactComment(pr, comment) : forgejo.react(pr));
  } catch (e) {
    console.error("reaction failed:", e);
  }
  const [reviews, notes] = await Promise.all([forgejo.reviews(pr), forgejo.issueComments(pr)]);
  const threads = await inlineComments(forgejo, pr, reviews);
  const footers = reviews.filter((r) => r.user === forgejo.login).map((r) => r.body.match(reviewFooter));
  const since = pushed ? footers.map((footer) => footer?.[1]).findLast(Boolean) : undefined;
  const checkout = await git.checkout(pr, base, head, since);
  try {
    const fixed = new Set(footers.flatMap((footer) => footer?.[2]?.split(",").map(Number) ?? []));
    const open = checkout.incremental ? openComments(forgejo.login, threads, fixed) : [];
    const diff = withoutSkipped(checkout.diff);
    const changed = changedLines(diff);
    const large = changed > largePR;
    console.log(
      `${key(pr)}: reviewing ${checkout.incremental ? `since ${since}` : "full diff"}, ${changed} changed lines, ${open.length} open comments`,
    );
    const {
      summary,
      recommendation,
      comments: all,
      addressed,
      model,
    } = await agent.review(
      { ...checkout, diff },
      large,
      open,
      conversation(description, notes, reviews, threads),
      signal,
    );
    const comments = all.filter((c) => !skipped(c.path));
    const lines = anchorable(diff);
    // Forgejo numbers removed lines against the PR base, not the last reviewed SHA
    const inline = comments.filter(
      (c) => lines.has(`${c.side} ${c.path}:${c.line}`) && !(checkout.incremental && c.side === "LEFT"),
    );
    const outside = comments.filter((c) => !inline.includes(c));
    let body = `**Recommendation:** ${recommendation}\n\n${summary}`;
    if (large)
      body += `\n\n_Partial review: this PR has ${changed} changed lines, so only the key files were reviewed._`;
    if (outside.length)
      body += `\n\n**Outside the diff:**\n\n${outside.map((c) => `- \`${c.path}:${c.line}\` ${label(c)}`).join("\n")}`;
    const fixes = new Map<BotComment, string>();
    for (const { commentId, sha } of addressed) {
      const finding = open.find((c) => c.id === commentId);
      if (!finding || fixes.has(finding)) continue;
      const matches = checkout.commitIds.filter((id) => id.startsWith(sha));
      if (matches.length === 1 && matches[0]) fixes.set(finding, matches[0]);
    }
    const fixedIds = Array.from(fixes.keys(), (c) => c.id).join(",");
    body = `${signed(body, model)}\n\n<!-- reviewer:sha=${head}${fixedIds ? `;fixed=${fixedIds}` : ""} -->`;
    console.log(
      `${key(pr)}: ${recommendation}, ${inline.length} inline, ${outside.length} outside the diff, ${all.length - comments.length} on skipped files, ${fixes.size} addressed`,
    );
    if (signal.aborted) return;
    await forgejo.createReview(pr, {
      event: "COMMENT",
      body,
      comments: inline.map((c) => ({
        path: c.path,
        ...position(c.side, c.line),
        body: signed(label(c), model),
      })),
    });
    for (const [finding, sha] of fixes) await forgejo.reply(pr, finding, signed(`Fixed in ${sha}.`, model));
  } finally {
    await git.remove(checkout);
  }
}

export async function reply(
  { forgejo, git, agent }: Adapters,
  pr: PR,
  comment: { id: number; body: string },
  mentioned: boolean,
) {
  const reviews = await forgejo.reviews(pr);
  const mine = reviews.filter((r) => r.user === forgejo.login);
  // Forgejo files a thread reply under the review that started the thread
  const ours = await inlineComments(forgejo, pr, mine);
  const thread = botThread(forgejo.login, ours, comment.id);
  if (!thread && !mentioned) return console.log(`${key(pr)}: comment ${comment.id} not for the bot, no reply`);
  console.log(`${key(pr)}: replying to comment ${comment.id}${thread ? " in a thread" : ""}`);
  try {
    await forgejo.reactComment(pr, comment.id);
  } catch (e) {
    console.error("reaction failed:", e);
  }
  const [{ base, head, description }, notes, theirs] = await Promise.all([
    forgejo.pull(pr),
    forgejo.issueComments(pr),
    inlineComments(
      forgejo,
      pr,
      reviews.filter((r) => !mine.includes(r)),
    ),
  ]);
  const checkout = await git.checkout(pr, base, head);
  try {
    const history = conversation(description, notes, reviews, ours, theirs);
    const { body, model } = await agent.reply(
      { ...checkout, diff: withoutSkipped(checkout.diff) },
      comment.body,
      thread,
      history,
      forgejo.login,
    );
    const text = signed(body, model);
    await (thread ? forgejo.reply(pr, thread[0], text) : forgejo.comment(pr, text));
  } finally {
    await git.remove(checkout);
  }
}

function key({ owner, repo, number }: PR) {
  return `${owner}/${repo}#${number}`;
}

function signed(body: string, model: string) {
  return `${body}\n\n<sub>Model: \`${model}\`</sub>`;
}

function label(c: Comment) {
  return `**${c.severity}:** ${c.body}`;
}

async function inlineComments(forgejo: Forgejo, pr: PR, reviews: { id: number }[]) {
  return (await Promise.all(reviews.map((r) => forgejo.comments(pr, r.id)))).flat();
}

function conversation(description: Note, ...notes: Note[][]) {
  return [description, ...notes.flat()].filter((n) => n.body).sort((a, b) => a.at.localeCompare(b.at));
}

function openComments(login: string, all: BotComment[], fixed: Set<number>) {
  return all.filter(
    (c) => c.user === login && !c.resolved && !fixed.has(c.id) && !all.some((o) => o.id < c.id && sameThread(o, c)),
  );
}

function botThread(login: string, comments: BotComment[], id: number): Thread | undefined {
  const comment = comments.find((c) => c.id === id);
  if (!comment) return;
  const [first, ...rest] = comments.filter((c) => c.id < id && sameThread(c, comment)).sort((a, b) => a.id - b.id);
  return first?.user === login ? [first, ...rest] : undefined;
}

function sameThread(a: BotComment, b: BotComment) {
  return a.review === b.review && a.path === b.path && a.line === b.line && a.side === b.side;
}
