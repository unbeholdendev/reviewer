import { expect, spyOn, test } from "bun:test";
import opened from "./fixtures/pull_request.opened.json";
import { send, setup } from "./harness";

const review = {
  summary: "Adds a signed webhook route.",
  recommendation: "nits",
  comments: [],
  addressed: [],
  model: "codex/m",
};
const pr = { owner: "unbeholden", repo: "reviewer", number: 27 };
const checkout = { dir: "/wt", diff: "", log: "", rules: "" };
const signature = "\n\n<sub>Model: `codex/m`</sub>";
const marker = `${signature}\n\n<!-- reviewer:sha=${opened.pull_request.head.sha} -->`;

test("an opened PR gets a COMMENT review with the summary and recommendation", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.method === "createReview")).toEqual([
    {
      adapter: "forgejo",
      method: "createReview",
      args: [
        pr,
        { event: "COMMENT", body: `**Recommendation:** nits\n\nAdds a signed webhook route.${marker}`, comments: [] },
      ],
    },
  ]);
});

test("a reopened PR gets a review", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", { ...opened, action: "reopened" });
  await app.idle();
  expect(calls.filter((c) => c.method === "createReview")).toHaveLength(1);
});

test("other PR actions and other events run no job", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", { ...opened, action: "closed" });
  await send(app, "issues", opened);
  await app.idle();
  expect(calls).toEqual([]);
});

test("the review runs in a checkout of the PR head, removed afterwards", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.adapter !== "forgejo")).toEqual([
    { adapter: "git", method: "checkout", args: [pr, opened.pull_request.base.sha, opened.pull_request.head.sha] },
    {
      adapter: "agent",
      method: "review",
      args: [
        checkout,
        false,
        [],
        [{ user: "agent", body: "Signed webhook endpoint\n\nCloses #3", at: "2026-09-25T08:00:00Z" }],
        expect.any(AbortSignal),
      ],
    },
    { adapter: "git", method: "remove", args: [checkout] },
  ]);
});

test("the checkout is removed when the review fails", async () => {
  const { app, calls } = setup({
    "git.checkout": checkout,
    "agent.review": () => Promise.reject(new Error("agent failed")),
  });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.adapter === "git").at(-1)).toEqual({
    adapter: "git",
    method: "remove",
    args: [checkout],
  });
});

test("comments on diff lines go inline, others move into the summary", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,3 +10,3 @@ fn",
    " keep",
    "-old",
    "+new",
    " keep",
  ].join("\n");
  const comments = [
    { path: "src/a.ts", line: 11, side: "RIGHT", body: "Null here.", severity: "blocking" },
    { path: "src/a.ts", line: 11, side: "LEFT", body: "Was fine.", severity: "nit" },
    { path: "src/a.ts", line: 12, side: "RIGHT", body: "Context line.", severity: "nit" },
    { path: "src/a.ts", line: 40, side: "RIGHT", body: "Far away.", severity: "nit" },
    { path: "src/b.ts", line: 1, side: "RIGHT", body: "Not in diff.", severity: "blocking" },
  ];
  const { app, calls } = setup({ "git.checkout": { ...checkout, diff }, "agent.review": { ...review, comments } });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toEqual({
    event: "COMMENT",
    body:
      [
        "**Recommendation:** nits\n\nAdds a signed webhook route.",
        "**Outside the diff:**\n\n- `src/a.ts:40` **nit:** Far away.\n- `src/b.ts:1` **blocking:** Not in diff.",
      ].join("\n\n") + marker,
    comments: [
      { path: "src/a.ts", new_position: 11, body: "**blocking:** Null here." + signature },
      { path: "src/a.ts", old_position: 11, body: "**nit:** Was fine." + signature },
      { path: "src/a.ts", new_position: 12, body: "**nit:** Context line." + signature },
    ],
  });
});

test("lockfiles and vendored files are not reviewed and get no comments", async () => {
  const section = (path: string) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new"].join("\n");
  const kept = section("src/a.ts");
  const diff = [
    section("bun.lock"),
    kept,
    section("web/package-lock.json"),
    section("yarn.lock"),
    section("pnpm-lock.yaml"),
    section("Cargo.lock"),
    section("go.sum"),
    section("vendor/lib/x.go"),
    section("web/node_modules/y/index.js"),
    'diff --git "a/caf\\303\\251/yarn.lock" "b/caf\\303\\251/yarn.lock"\n@@ -1 +1 @@\n-old\n+new',
  ].join("\n");
  const comments = [
    { path: "src/a.ts", line: 1, side: "RIGHT", body: "Real.", severity: "nit" },
    { path: "bun.lock", line: 1, side: "RIGHT", body: "Lock.", severity: "nit" },
    { path: "vendor/lib/x.go", line: 1, side: "RIGHT", body: "Vendored.", severity: "nit" },
  ];
  const { app, calls } = setup({ "git.checkout": { ...checkout, diff }, "agent.review": { ...review, comments } });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.find((c) => c.adapter === "agent")?.args[0]).toEqual({ ...checkout, diff: `${kept}\n` });
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toEqual({
    event: "COMMENT",
    body: `**Recommendation:** nits\n\nAdds a signed webhook route.${marker}`,
    comments: [{ path: "src/a.ts", new_position: 1, body: "**nit:** Real." + signature }],
  });
});

test("a draft PR is not reviewed", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", { ...opened, pull_request: { ...opened.pull_request, draft: true } });
  await app.idle();
  expect(calls).toEqual([]);
});

test("a PR that comes out of draft gets a review, other title edits do not", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  const edited = (from: string) => ({ ...opened, action: "edited", changes: { title: { from } } });
  await send(app, "pull_request", edited("Rename thing"));
  await send(app, "pull_request", { ...edited("WIP: x"), pull_request: { ...opened.pull_request, draft: true } });
  await send(app, "pull_request", { ...edited("WIP: x"), pull_request: { ...opened.pull_request, state: "closed" } });
  await app.idle();
  expect(calls).toEqual([]);
  await send(app, "pull_request", edited("WIP: Signed webhook endpoint"));
  await send(app, "pull_request", edited("[wip] Signed webhook endpoint"));
  await app.idle();
  expect(calls.filter((c) => c.method === "createReview")).toHaveLength(2);
});

test("a PR labelled no-review runs no job", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  const pull_request = { ...opened.pull_request, labels: [{ name: "bug" }, { name: "no-review" }] };
  await send(app, "pull_request", { ...opened, pull_request });
  await send(app, "pull_request", { ...opened, action: "reopened", pull_request });
  await send(app, "pull_request", {
    ...opened,
    action: "edited",
    changes: { title: { from: "WIP: x" } },
    pull_request,
  });
  await app.idle();
  expect(calls).toEqual([]);
});

const lines = (path: string, n: number) =>
  [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,0 +1,${n} @@`,
    ...Array(n).fill("+x"),
  ].join("\n");

test("a PR over 3000 changed lines gets a partial review with a note", async () => {
  const diff = lines("src/a.ts", 3001);
  const { app, calls } = setup({ "git.checkout": { ...checkout, diff }, "agent.review": review });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.find((c) => c.adapter === "agent")?.args[1]).toBe(true);
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toMatchObject({
    body: `**Recommendation:** nits\n\nAdds a signed webhook route.\n\n_Partial review: this PR has 3001 changed lines, so only the key files were reviewed._${marker}`,
  });
});

test("filtered files do not count towards the large-PR threshold", async () => {
  const diff = [lines("bun.lock", 5000), lines("src/a.ts", 3000)].join("\n");
  const { app, calls } = setup({ "git.checkout": { ...checkout, diff }, "agent.review": review });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.find((c) => c.adapter === "agent")?.args[1]).toBe(false);
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toMatchObject({
    body: `**Recommendation:** nits\n\nAdds a signed webhook route.${marker}`,
  });
});

test("the PR gets a 👀 reaction before the review starts", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls[0]).toEqual({ adapter: "forgejo", method: "react", args: [pr] });
});

test("a failed reaction does not stop the review", async () => {
  const { app, calls } = setup({
    "forgejo.react": () => Promise.reject(new Error("no permission")),
    "git.checkout": checkout,
    "agent.review": review,
  });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.method === "createReview")).toHaveLength(1);
});

test("a PR payload that fails validation runs no job", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", { ...opened, repository: { name: "reviewer" } });
  await app.idle();
  expect(calls).toEqual([]);
});

test("the bot's own events run no job", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review });
  await send(app, "pull_request", { ...opened, sender: { login: "reviewer-bot" } });
  await app.idle();
  expect(calls).toEqual([]);
});

test("a push reviews the commits since the latest marker in the bot's reviews", async () => {
  const { app, calls } = setup({
    "git.checkout": checkout,
    "agent.review": review,
    "forgejo.reviews": [
      { user: "reviewer-bot", at: "", body: "old\n\n<!-- reviewer:sha=aaa -->" },
      { user: "reviewer-bot", at: "", body: "new\n\n<!-- reviewer:sha=bbb -->" },
      { user: "reviewer-bot", at: "", body: "no marker" },
      { user: "reviewer-bot", at: "", body: "echoed <!-- reviewer:sha=ddd --> mid-body" },
      { user: "mallory", at: "", body: "<!-- reviewer:sha=ccc -->" },
    ],
  });
  await send(app, "pull_request", { ...opened, action: "synchronized" });
  await app.idle();
  const { base, head } = opened.pull_request;
  expect(calls.find((c) => c.adapter === "git")?.args).toEqual([pr, base.sha, head.sha, "bbb"]);
  expect(calls.filter((c) => c.method === "createReview")).toHaveLength(1);
});

test("a push with no marker gets a full review", async () => {
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": review, "forgejo.reviews": [] });
  await send(app, "pull_request", { ...opened, action: "synchronized" });
  await app.idle();
  const { base, head } = opened.pull_request;
  expect(calls.find((c) => c.adapter === "git")?.args).toEqual([pr, base.sha, head.sha, undefined]);
});

const botComment = (id: number, body: string, resolved = false, user = "reviewer-bot") => ({
  id,
  review: 1,
  user,
  path: "src/a.ts",
  line: id,
  side: "RIGHT",
  body,
  resolved,
  at: "",
});

test("an incremental review sees the bot's open thread starters and replies once to each one addressed", async () => {
  const open = botComment(10, "**nit:** Rename this.");
  const legacy = botComment(12, "**blocking:** Still open.");
  const spoofed = botComment(16, "**nit:** Still open.");
  const ambiguous = botComment(18, "**nit:** Still open.");
  const substring = botComment(19, "**nit:** Still open.");
  const full = botComment(20, "**nit:** Fix this too.");
  const sha = `bbb1111${"2".repeat(33)}`;
  const { app, calls } = setup({
    "git.checkout": {
      ...checkout,
      incremental: true,
      log: `commit ${sha}\n\n    Mention fff9999 in the commit message\n`,
      commitIds: [sha, `aaa1234${"1".repeat(33)}`, `aaa1234${"2".repeat(33)}`],
    },
    "forgejo.reviews": [
      { id: 1, user: "reviewer-bot", at: "", body: "<!-- reviewer:sha=aaa -->" },
      { id: 2, user: "reviewer-bot", at: "", body: "<!-- reviewer:sha=bbb;fixed=21 -->" },
      { id: 3, user: "mallory", at: "", body: "<!-- reviewer:sha=aaa;fixed=16 -->" },
    ],
    "forgejo.comments": (_pr: unknown, id: number) =>
      id === 1
        ? [
            open,
            botComment(11, "**nit:** Resolved already.", true),
            legacy,
            { ...botComment(13, "Fixed in abc1234.\n\n<!-- reviewer:fixed=12 -->"), line: 12 },
            botComment(14, "**nit:** Planted by someone else.", false, "mallory"),
            { ...botComment(22, "Fixed in abc1234.\n\n<!-- reviewer:fixed=16 -->", false, "mallory"), line: 16 },
            spoofed,
            { ...botComment(17, "<!-- reviewer:sha=abc1234;fixed=16 -->"), line: 10 },
            ambiguous,
            substring,
            full,
            botComment(21, "**nit:** Fixed in an earlier review."),
          ]
        : [],
    "forgejo.issueComments": [{ user: "reviewer-bot", body: "<!-- reviewer:sha=abc1234;fixed=16 -->", at: "" }],
    "agent.review": {
      ...review,
      summary: "<!-- reviewer:sha=abc1234;fixed=12 -->",
      addressed: [
        { commentId: 10, sha: "bbb1111" },
        { commentId: 10, sha: "bbb1111" },
        { commentId: 11, sha: "bbb1111" },
        { commentId: 14, sha: "bbb1111" },
        { commentId: 16, sha: "fff9999" },
        { commentId: 18, sha: "aaa1234" },
        { commentId: 19, sha: "2222222" },
        { commentId: 20, sha },
        { commentId: 21, sha: "bbb1111" },
        { commentId: 99, sha: "bbb1111" },
      ],
    },
  });
  await send(app, "pull_request", { ...opened, action: "synchronized" });
  await app.idle();
  expect(calls.find((c) => c.adapter === "agent")?.args[2]).toEqual([
    open,
    legacy,
    spoofed,
    ambiguous,
    substring,
    full,
  ]);
  expect(calls.find((c) => c.method === "checkout")?.args[3]).toBe("bbb");
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toMatchObject({
    body: `**Recommendation:** nits\n\n<!-- reviewer:sha=abc1234;fixed=12 -->${signature}\n\n<!-- reviewer:sha=${opened.pull_request.head.sha};fixed=10,20 -->`,
  });
  expect(calls.filter((c) => c.method === "reply").map((c) => c.args)).toEqual([
    [pr, open, `Fixed in ${sha}.${signature}`],
    [pr, full, `Fixed in ${sha}.${signature}`],
  ]);
});

test("a full review sees no open comments", async () => {
  const { app, calls } = setup({
    "git.checkout": checkout,
    "forgejo.reviews": [{ id: 1, user: "reviewer-bot", at: "", body: "<!-- reviewer:sha=aaa -->" }],
    "forgejo.comments": [botComment(10, "**nit:** Rename this.")],
    "agent.review": { ...review, addressed: [{ commentId: 10, sha: "bbb1111" }] },
  });
  await send(app, "pull_request", { ...opened, action: "synchronized" });
  await app.idle();
  expect(calls.find((c) => c.adapter === "agent")?.args[2]).toEqual([]);
  expect(calls.filter((c) => c.method === "reply")).toEqual([]);
});

test("an incremental review moves comments on removed lines into the summary", async () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n");
  const comments = [
    { path: "src/a.ts", line: 1, side: "LEFT", body: "Was fine.", severity: "nit" },
    { path: "src/a.ts", line: 1, side: "RIGHT", body: "New.", severity: "nit" },
  ];
  const { app, calls } = setup({
    "git.checkout": { ...checkout, diff, incremental: true },
    "forgejo.reviews": [],
    "agent.review": { ...review, comments },
  });
  await send(app, "pull_request", { ...opened, action: "synchronized" });
  await app.idle();
  expect(calls.find((c) => c.method === "createReview")?.args[1]).toMatchObject({
    body: `**Recommendation:** nits\n\nAdds a signed webhook route.\n\n**Outside the diff:**\n\n- \`src/a.ts:1\` **nit:** Was fine.${marker}`,
    comments: [{ path: "src/a.ts", new_position: 1, body: "**nit:** New." + signature }],
  });
});

test("a failed review posts one failure comment and logs the error to stdout", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = new Error("agent failed");
  const { app, calls } = setup({ "git.checkout": checkout, "agent.review": () => Promise.reject(error) });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.method === "comment")).toEqual([
    {
      adapter: "forgejo",
      method: "comment",
      args: [pr, "The review failed. Retry with `@reviewer-bot review again`."],
    },
  ]);
  expect(log).toHaveBeenCalledWith("webhook job failed:", error);
  log.mockRestore();
});

test("a failed checkout also posts a failure comment", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const { app, calls } = setup({ "git.checkout": () => Promise.reject(new Error("git failed")) });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(calls.filter((c) => c.method === "comment")).toHaveLength(1);
  log.mockRestore();
});

test("a failed failure comment still logs the original error", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = new Error("git failed");
  const { app } = setup({
    "git.checkout": () => Promise.reject(error),
    "forgejo.comment": () => Promise.reject(new Error("forgejo down")),
  });
  await send(app, "pull_request", opened);
  await app.idle();
  expect(log).toHaveBeenCalledWith("webhook job failed:", error);
  log.mockRestore();
});
