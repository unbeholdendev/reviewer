import { expect, spyOn, test } from "bun:test";
import { pull_request } from "./fixtures/pull_request.opened.json";
import { send, setup } from "./harness";

const pr = { owner: "unbeholden", repo: "reviewer", number: 27 };
const checkout = { dir: "/wt", diff: "diff --git a/x b/x\n", log: "", rules: "" };
const description = { user: "alice", body: "Add x\n\nWhy.", at: "2026-01-01T00:00:00Z" };
const shas = { base: "b".repeat(40), head: "c".repeat(40), description };
const mention = {
  action: "created",
  is_pull: true,
  issue: { number: 27, pull_request: {} },
  comment: { id: 99, body: "@reviewer-bot why is this safe?", user: { login: "alice" } },
  repository: { name: "reviewer", owner: { login: "unbeholden" } },
  sender: { login: "alice" },
};
const returns = {
  "forgejo.reviews": [],
  "forgejo.pull": shas,
  "git.checkout": checkout,
  "agent.reply": { body: "Because.", model: "codex/m" },
};

test("a PR comment mentioning the bot gets 👀, then a reply from the diff and comment", async () => {
  const { app, calls } = setup(returns);
  await send(app, "issue_comment", mention);
  await app.idle();
  expect(calls).toEqual([
    { adapter: "forgejo", method: "pull", args: [pr] },
    { adapter: "forgejo", method: "reviews", args: [pr] },
    { adapter: "forgejo", method: "reactComment", args: [pr, 99] },
    { adapter: "forgejo", method: "pull", args: [pr] },
    { adapter: "forgejo", method: "issueComments", args: [pr] },
    { adapter: "git", method: "checkout", args: [pr, shas.base, shas.head] },
    {
      adapter: "agent",
      method: "reply",
      args: [checkout, mention.comment.body, undefined, [description], "reviewer-bot"],
    },
    { adapter: "forgejo", method: "comment", args: [pr, "Because.\n\n<sub>Model: `codex/m`</sub>"] },
    { adapter: "git", method: "remove", args: [checkout] },
  ]);
});

test("a mention ending a sentence counts", async () => {
  const { app, calls } = setup(returns);
  await send(app, "issue_comment", {
    ...mention,
    comment: { ...mention.comment, body: "Over to you, @Reviewer-Bot." },
  });
  await app.idle();
  expect(calls.filter((c) => c.method === "comment")).toHaveLength(1);
});

test("a failed reaction doesn't stop the reply", async () => {
  const { app, calls } = setup({ ...returns, "forgejo.reactComment": () => Promise.reject(new Error("403")) });
  await send(app, "issue_comment", mention);
  await app.idle();
  expect(calls.filter((c) => c.method === "comment")).toHaveLength(1);
});

test("comments that don't mention the bot, edits, and issue comments are ignored", async () => {
  const { app, calls } = setup(returns);
  await send(app, "issue_comment", { ...mention, comment: { ...mention.comment, body: "looks fine" } });
  await send(app, "issue_comment", { ...mention, comment: { ...mention.comment, body: "cc @reviewer-botany" } });
  await send(app, "issue_comment", { ...mention, action: "edited" });
  await send(app, "issue_comment", { ...mention, is_pull: false, issue: { number: 27, pull_request: null } });
  await app.idle();
  expect(calls.map((c) => c.method)).toEqual(["pull", "reviews", "pull", "reviews"]);
});

const botComment = (id: number, user: string, body: string) => ({
  id,
  review: 5,
  user,
  path: "src/x.ts",
  line: 3,
  side: "RIGHT",
  body,
  resolved: false,
  at: "",
});
const thread = [
  botComment(10, "reviewer-bot", "**nit:** rename this"),
  botComment(11, "alice", "to what?"),
  botComment(12, "bob", "elsewhere"),
];
const threadReturns = {
  ...returns,
  "forgejo.reviews": [
    { id: 4, user: "alice", at: "", body: "" },
    { id: 5, user: "reviewer-bot", at: "", body: "" },
  ],
  "forgejo.comments": (_: unknown, review: number) =>
    review === 5 ? [...thread, { ...botComment(13, "bob", "other line"), line: 9 }] : [],
};
const threadReply = { ...mention, comment: { ...mention.comment, id: 11, body: "to what?" } };
const writes = <T extends { adapter: string; method: string }>(calls: T[]) =>
  calls.filter((c) => c.adapter !== "forgejo" || ["reactComment", "reply", "comment"].includes(c.method));

test("a reply in a bot thread gets 👀, then an answer in that thread with the history", async () => {
  const { app, calls } = setup(threadReturns);
  await send(app, "issue_comment", threadReply);
  await app.idle();
  expect(writes(calls)).toEqual([
    { adapter: "forgejo", method: "reactComment", args: [pr, 11] },
    { adapter: "git", method: "checkout", args: [pr, shas.base, shas.head] },
    {
      adapter: "agent",
      method: "reply",
      args: [
        checkout,
        "to what?",
        [thread[0]],
        [...thread, { ...botComment(13, "bob", "other line"), line: 9 }, description],
        "reviewer-bot",
      ],
    },
    { adapter: "forgejo", method: "reply", args: [pr, thread[0], "Because.\n\n<sub>Model: `codex/m`</sub>"] },
    { adapter: "git", method: "remove", args: [checkout] },
  ]);
});

test("a mention in a bot thread is answered in the thread", async () => {
  const { app, calls } = setup(threadReturns);
  await send(app, "issue_comment", {
    ...threadReply,
    comment: { ...threadReply.comment, body: "@reviewer-bot to what?" },
  });
  await app.idle();
  expect(calls.filter((c) => c.method === "comment")).toEqual([]);
  expect(calls.filter((c) => c.method === "reply").map((c) => c.adapter)).toEqual(["agent", "forgejo"]);
});

test("replies in threads the bot didn't start are ignored", async () => {
  const { app, calls } = setup({
    ...threadReturns,
    "forgejo.comments": (_: unknown, review: number) =>
      review === 4 ? [botComment(20, "alice", "hm"), botComment(21, "bob", "yes")] : [],
  });
  await send(app, "issue_comment", { ...threadReply, comment: { ...threadReply.comment, id: 21 } });
  await app.idle();
  expect(writes(calls)).toEqual([]);
});

const review = { summary: "Fine.", recommendation: "looks-good", comments: [], addressed: [], model: "codex/m" };
const again = (body: string) => ({ ...mention, comment: { ...mention.comment, body } });

test('"@bot review again" gets 👀 and a full base..head review, ignoring the SHA marker', async () => {
  const { app, calls } = setup({ ...returns, "agent.review": review });
  await send(app, "issue_comment", again("@reviewer-bot, review again"));
  await app.idle();
  expect(calls.filter((c) => c.method !== "createReview")).toEqual([
    { adapter: "forgejo", method: "pull", args: [pr] },
    { adapter: "forgejo", method: "reactComment", args: [pr, 99] },
    { adapter: "forgejo", method: "reviews", args: [pr] },
    { adapter: "forgejo", method: "issueComments", args: [pr] },
    { adapter: "git", method: "checkout", args: [pr, shas.base, shas.head, undefined] },
    { adapter: "agent", method: "review", args: [checkout, false, [], [description], expect.any(AbortSignal)] },
    { adapter: "git", method: "remove", args: [checkout] },
  ]);
  expect(calls.filter((c) => c.method === "createReview")).toHaveLength(1);
});

test('text after "review again" is also answered as a question', async () => {
  const { app, calls } = setup({ ...returns, "agent.review": review });
  const body = "@Reviewer-Bot review again, and why is this safe?";
  await send(app, "issue_comment", again(body));
  await app.idle();
  expect(calls.filter((c) => c.adapter === "agent").map((c) => [c.method, c.args[1]])).toEqual([
    ["review", false],
    ["reply", body],
  ]);
  expect(calls.filter((c) => c.method === "comment")).toEqual([
    { adapter: "forgejo", method: "comment", args: [pr, "Because.\n\n<sub>Model: `codex/m`</sub>"] },
  ]);
});

test('"review again" without the mention is not a command', async () => {
  const { app, calls } = setup({ ...returns, "agent.review": review });
  await send(app, "issue_comment", again("please review again"));
  await app.idle();
  expect(writes(calls)).toEqual([]);
});

test("a mention or command quoted in code is neither answered nor run", async () => {
  const { app, calls } = setup({ ...returns, "agent.review": review });
  await send(app, "issue_comment", again("Fixed. The `@reviewer-bot review again` comment needs no change."));
  await send(app, "issue_comment", again("Run:\n\n```\n@reviewer-bot review again\n```"));
  await send(app, "issue_comment", again("Run:\n\n~~~\n@reviewer-bot review again\n~~~"));
  await app.idle();
  expect(writes(calls)).toEqual([]);
});

test.each([
  ["review again", again("@reviewer-bot review again"), returns],
  ["review again with a question", again("@reviewer-bot review again, and why?"), returns],
  ["a mention", mention, returns],
  ["a reply in a bot thread", threadReply, threadReturns],
])("no-review skips %s before loading context", async (_name, payload, responses) => {
  const { app, calls } = setup({
    ...responses,
    "forgejo.pull": { ...shas, labels: ["no-review"] },
    "agent.review": review,
  });
  await send(app, "issue_comment", payload);
  await app.idle();
  expect(calls).toEqual([{ adapter: "forgejo", method: "pull", args: [pr] }]);
});

test("comment dispatch reads the no-review label from the Forgejo pull response", async () => {
  const fakeFetch = async (input: Parameters<typeof fetch>[0]) => {
    switch (String(input)) {
      case "http://forgejo.test/api/v1/user":
        return Response.json({ login: "reviewer-bot" });
      case "http://forgejo.test/api/v1/repos/unbeholden/reviewer/pulls/27":
        return Response.json({ ...pull_request, labels: [{ name: "no-review" }] });
      default:
        throw new Error(`Unexpected request: ${input}`);
    }
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeFetch, { preconnect() {} }));
  try {
    const { forgejo } = await import("../src/forgejo");
    const { app, calls } = setup({ ...returns, "forgejo.pull": forgejo.pull });
    await send(app, "issue_comment", mention);
    await app.idle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([{ adapter: "forgejo", method: "pull", args: [pr] }]);
  } finally {
    fetchMock.mockRestore();
  }
});
