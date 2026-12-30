# reviewer

A code review bot for Forgejo. It reviews pull requests with the Codex, Claude Code and Antigravity CLIs, signed in with your subscriptions, and answers questions in the comments.

This is a mirror of my self-hosted repo.

## What it does

- Reviews a PR when it is opened, reopened, or taken out of draft (a title that drops its `WIP:` or `[WIP]` prefix). Posts a review with a recommendation, a summary and inline comments.
- Reviews again on each push, looking only at the new commits. A new push cancels a review still running for the old one. Replies "Fixed in …" to its own comments the new commits fix.
- Answers when someone mentions it in a PR comment, outside code, or replies in a thread it started.
- Reviews on demand: `@<bot> review again`.
- Skips PRs labelled `no-review`, and lockfiles and vendored code.
- Reacts 👀 when it starts.
- Ends every comment with the model that wrote it.
- Tries the models in `REVIEW_MODELS`, or the [`models` file](#switching-models), in order. If one fails, hits a limit, returns invalid output twice or runs for 10 minutes, the next one takes over.

Fix state comes from the bot's review footer. A cited SHA must identify one commit in the reviewed range. Older reviews still mark where the next review starts. Older "Fixed in …" replies stay visible, and their findings may be reviewed again unless the thread was resolved in Forgejo.

It reads `REVIEW.md` and `AGENTS.md` from the PR base as the repository's rules.

## Safety

The PR is untrusted. Each CLI runs in an empty temporary directory and gets the checkout as an extra directory, so it loads no settings, hooks, MCP servers, skills or context files from the PR. Repository rules come from the PR base, not its head. Each CLI gets only `PATH` and its own credential directory in its environment, which is also its `HOME`, not the bot's Forgejo token or the server's home.

- Codex runs shell commands in its sandbox with a permission profile that can read only system files, the checkout and Codex itself. It cannot write, reach the network or see `credentials/`.
- Claude Code has only `Read`, `Grep` and `Glob`, in `dontAsk` mode. It denies reads outside the checkout.
- Antigravity runs in its default mode with deny rules for commands, writes, URLs, MCP, `/proc` and `credentials/`. Headless runs refuse any action that would need approval.

Run the bot in a dedicated container with only the credentials and repositories it needs.

## Setup

1. Make a Forgejo user for the bot and a token for it with read and write access to repositories and issues.
2. Have a ChatGPT, Claude and Google account with a subscription for each CLI you use. The bot refuses API-key sign-ins.
3. Copy `.env.example` to `.env` and fill it in:

   | Variable | |
   |---|---|
   | `FORGEJO_URL` | your Forgejo, e.g. `https://forgejo.example.com` |
   | `FORGEJO_TOKEN` | the bot user's token |
   | `WEBHOOK_SECRET` | any random string |
   | `REVIEW_MODELS` | comma-separated `cli/model-id` pairs, tried in order. `cli` is `codex`, `claude` or `antigravity`. Default `codex/gpt-6.2-sol,claude/claude-opus-5-6,antigravity/gemini-4-neon-high` |
   | `CREDENTIALS_DIR` | where sign-ins are saved, default `credentials` |
   | `CONCURRENCY` | reviews at once, default 2 |

4. Run `./deploy.sh` in a terminal from your clone of this repo. It builds the image, checks each sign-in, asks you to sign in where needed, then starts the bot on port 3000.
5. Give the bot user access to each repository, and add a webhook to it (or to the org):
   - URL: `http://<host>:3000/webhook`
   - Content type: `application/json`
   - Secret: `WEBHOOK_SECRET`
   - Events: Pull request, Pull request synchronized, and Pull request comments (not Issue comments)

## Deployment and subscription sign-in

Run `./deploy.sh` from a clone of this repo on the deployment host. Git and Docker Compose are the only host dependencies. The image pins Codex and Claude Code in `bun.lock` and Antigravity's `agy` by checksum. To update, run `git pull`, then `./deploy.sh` again.

To pull a prebuilt image instead of building, add an untracked `compose.override.yml` (needs Docker Compose 2.24 or later):

```yaml
services:
  reviewer:
    image: registry.example.com/you/reviewer:latest
    build: !reset null
```

`deploy.sh` runs `bun src/login.ts` in a one-off container. For each CLI in `REVIEW_MODELS`, or the `models` file if there is one, it checks the saved sign-in and, if it is missing or not a subscription, runs that CLI's own login:

- Codex: `codex login --device-auth` prints a URL and a code. Device code sign-in must be allowed in your ChatGPT security settings.
- Claude Code: `claude auth login --claudeai` prints a URL. Sign in and paste the code back.
- Antigravity: `agy` prints a Google sign-in URL. Sign in and paste the code from the page back.

The service starts only after every sign-in succeeds, so a failed or cancelled sign-in leaves a running service alone. Without a terminal, deployment fails with an instruction to rerun interactively. The check runs on its own with:

```sh
docker compose run --rm reviewer bun src/login.ts
```

Compose mounts `./credentials` at `/app/credentials`, with one directory per CLI: `codex`, `claude` and `antigravity`. The CLIs refresh their tokens there, so it must stay writable. Do not commit or share it. To sign in again, remove that CLI's directory and rerun `./deploy.sh`. Your plans' limits and each provider's terms apply.

Compose sets `seccomp=unconfined` because Codex's sandbox needs user namespaces, which Docker's default seccomp profile blocks. On hosts that restrict unprivileged user namespaces, such as Ubuntu 24.04 with AppArmor, also add `apparmor=unconfined`. Without the sandbox, Codex's commands fail and it reviews from the diff alone.

### Switching models

To switch models without a restart, put a list in the `REVIEW_MODELS` format in a file called `models` in `CREDENTIALS_DIR`. It replaces `REVIEW_MODELS` from the next review or reply. With Compose:

```sh
docker compose exec reviewer sh -c 'echo claude/claude-opus-5-6 > /app/credentials/models'
```

Delete the file to go back to `REVIEW_MODELS`. If it is invalid or unreadable, the bot logs why and uses `REVIEW_MODELS`. A newly listed CLI must already be signed in. The eval scripts follow the file too.

## Development

Needs [Bun](https://bun.sh), git, and `agy` on `PATH` for Antigravity. Codex and Claude Code install with `bun install`. Set the variables above in `.env`.

```sh
bun install
bunx biome check .
bunx tsc
bun test
bun src/server.ts
```

### Review quality eval

Run the five real-model cases separately from the offline tests:

```sh
bun eval/review.ts
```

This calls `agent.review` with the current prompts, `REVIEW_MODELS` (or the `models` file) and the sign-ins in `CREDENTIALS_DIR`. It uses your subscriptions' limits. Each printed review names the model that wrote it. `bun eval/review.ts --help` needs no credentials.

The eval creates local Git repositories, generates diffs and commit logs, and removes each checkout after the review, including on errors. It does not contact Forgejo or fetch Git repositories. Missing Forgejo-only environment variables get inert defaults; model and auth settings are unchanged. Case names and expected findings stay outside the model's input.

The cases in `eval/cases.ts` define these outcomes:

| Case | Expected result |
|---|---|
| Cross-file expiry units | Block on the changed calculation: an unchanged caller passes seconds, but the result uses milliseconds. |
| Deliberate ownership bypass | Block on members deleting another user's document, despite the author's explanation. The checkout's unchanged permissions contract allows only owners and admins. |
| Clean blank-name handling | `looks-good`, no findings. |
| Incremental unresolved quota finding | Keep `blocking` without repeating or marking the open finding addressed, even though its file is absent from the new diff. |
| Incremental fixed quota finding | `looks-good`, no new findings; mark the open finding addressed with the fixing commit's SHA. |

The runner prints each expected outcome, the full actual review, scoring failures and a pass count. Any failed case or error exits nonzero. Bug findings must have blocking severity, the expected file and line region, and text matching every trigger-evidence regex listed in `eval/cases.ts`. Extra findings fail, including on the clean control. These deterministic checks use no LLM judge. Regexes can reject a valid paraphrase or accept a misleading explanation that contains the expected words; read the printed findings before drawing conclusions. Five small cases do not establish general review quality.

To review a real PR from a local clone and save the result as JSON:

```sh
bun eval/pr.ts <clone> <base> <head> <output.json> [description-file]
```

The clone must already hold both commits. The review is never partial, whatever the PR's size, and nothing scores it: read the saved findings.

Fixture, scoring and checkout checks run offline as part of `bun test`, or on their own:

```sh
bun test eval/
```
