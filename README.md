# blyxt

A Telegram client for [Blygger](https://blygger.org/spec/0.4/): write in a Telegram group, publish to a blyg.

blyxt is both publisher and subscriber. It is one Cloudflare Worker that receives the Telegram webhook, keeps the blyg in D1, and serves every protocol surface directly — so a message is live as soon as it is sent. `rslantonie.com/blyg/*` is rewritten to the Worker by Vercel, which keeps the blyg's identity at `https://rslantonie.com/blyg/`.

## The group

One Telegram supergroup with Topics:

- **Pub** — send text, it becomes a public thread (start it with `/fragment` to publish a fragment instead, up to 2,000 characters; the flag stays in your message and edits read past it); edit it to publish a new version. Every new version carries a changelog note. Reply `/note <what you're changing>` to the post before editing it, and the next edit within an hour publishes with it (`/note` alone drops it). Otherwise, with `ANTHROPIC_API_KEY` set, Haiku writes a one-sentence note, marked `generated: true` in the changelog; it describes the change and never repeats a removed word. Without the key (or if Haiku fails or its note is refused), the edit is *held*: nothing publishes, and blyxt asks what changed. Reply to that question with your note (or `/note <text>` to the post) and the held edit publishes with it; edit again first to change what's held. To drop it, reply `/discard`, edit it back, or just leave it: after an hour with no note it's dropped and the post stays as published (Telegram won't let a bot change your message back, so it keeps showing the edit). `/republish` with different words takes its note as `/republish <note>`, and a revision draft without one as `/publish <note>`. Reply to one of your posts to publish a thread that quotes it (select part of the post first to quote just that part), or put `![[id]]` on a line of its own. Either bracket form takes a label after a pipe: `[[id | this]]` links with *this* as its text, and `![[id | a note]]` keeps a quote's source readable (blyxt labels the quotes it writes for you). Every `[[id]]` link is listed in the post's `links` (§10.3a), and a link to a followed blyg tells it with a Webmention, as a notice; a plain markdown link to a page is the silent way to cite. A fragment can't quote, and an edit can take it up to the 2,000-character cap, never past it; a thread has no cap. To publish AI text you pasted from another tool, mark it `[TK]impyrt=<pasted text>[/TK]` (or `[TK]impyrt <model>=…[/TK]` when you know the model), Blygger Studio's grammar: the marks are stripped from what publishes, the pasted words are wrapped in `blyg-tk-gen` (a `<div>` when the scope stands as its own paragraphs, a `<span>` inline), and each scope adds a `generated` entry with no sources (§5.7 rule 7). A quote can't sit inside one, and blyxt runs no model, so any other `[TK]` is refused. Reply `/withdraw [note]` to a published post to withdraw it: its content is emptied everywhere and its page stays as an endcap; reply `/republish [note]` to bring it back. Pin a post in Telegram (or reply `/pin [vN]`) to pin that version forever at `items/{id}/v{n}.json` and `f/{id}/v{n}/`. A thread that opens with a quote is a *stub* of the post it quotes (§10.6): reply in Pub to one of your posts, or reply from Pub to a followed post in Sub (Telegram's reply in another topic; select part of it first to quote just that), or start a message with a post's link (or `![[id]]`) and put your words under it. Followed posts quote from blyxt's last-read copy, never a live fetch, and the blyg you stubbed or quoted gets a Webmention (retried from the cron if it fails).
- **Drafts from other clients** — an agent or script can propose a post with `bun run draft <file.md>` (or `POST /api/drafts` with `Authorization: Bearer $DRAFT_TOKEN`). The bot previews it in Pub, attaching the whole markdown when the preview is cut short; reply `/publish` to it to publish v1, or `/discard` to drop it. A new draft publishes as a thread; `--fragment` (`"fragment": true`) makes it a fragment. Nothing is public until you publish, so Pub stays the point of publish. `--generated-by <model>` (and `--source <id>@v<n>` for posts it drew on: yours, or a followed blyg's at the version blyxt holds, which gets a Webmention) publishes the post disclosed as machine-generated: `generated` in its document and its body wrapped in `blyg-tk-gen` (§5.7). The prompt is never sent. A published draft's preview stands for the post: `/withdraw`, `/republish` and pinning work on it. To revise one, send a revision draft with `--update <id|link> --note "what changed"` (add `--note-generated` when the client wrote the note): its preview chains under the post, shows the version bump and which sections change, and `/publish` makes the next version, with the note in the changelog and feed. A revision written against an older version won't publish over a newer one.
- **Sub** — `/subscribe <url>` follows a blyg (a blyg URL, its site's homepage, or its feed all work), `/unsubscribe <url>`, `/subscriptions`. Followed blygs are polled every 15 minutes: new items are posted here, new versions edit the posted message, withdrawals blank it. Each quote in a post is followed by a ↳ link to what it quotes. A blyg that rewrites its history, edits without a new version, or serves a bad `content_hash` gets a ⚠ notice; one without an archive index is followed through its feed. A plain RSS or Atom feed can be followed too: its posts show as title, summary and link, marked RSS. Once a post is over an hour old, a new version or withdrawal also gets a reply under it so it shows up at the bottom; more versions within the hour edit that reply.
- **More Sub topics** — each is a grouping that follows its own blygs. `/newsub <name>` creates one (the bot needs the "manage topics" admin right); `/sub <name>` in any other topic adopts it, or renames a grouping. `/subscriptions` in the first Sub topic lists every grouping. A blyg followed in several groupings is fetched once per poll; deleting a topic drops its grouping.
- **Admin** — status, AI chat. (Planned.)

Only `OWNER_USER_ID` acts, and only in these topics.

## Develop

```sh
bun install
cp .dev.vars.example .dev.vars    # bot token + webhook secret
bun run db:migrate                # local D1
bun run dev                       # http://localhost:8787/blyg.json
bun test && bun run typecheck
```

## Deploy

1. Bot: create with @BotFather, turn privacy mode off (`/setprivacy` → Disable), add it to the group as an admin.
2. Ids: with no webhook set, post in each topic and run `bun run discover`; put the chat, Pub topic and your user id in `wrangler.jsonc`.
3. Cloudflare: `bunx wrangler login` (or put `CLOUDFLARE_API_TOKEN=...` in `.cloudflare.env` and `set -a; . ./.cloudflare.env`), `bunx wrangler d1 create blyxt` (copy `database_id` into `wrangler.jsonc`), `bun run db:migrate:remote`, `bunx wrangler secret put TELEGRAM_BOT_TOKEN`, `bunx wrangler secret put TELEGRAM_WEBHOOK_SECRET`, optionally `bunx wrangler secret put DRAFT_TOKEN` for drafts, `bun run deploy`.
4. Webhook: `bun run set-webhook https://blyxt.<account>.workers.dev`.
5. motherbase `vercel.json`: rewrite `/blyg/:path*` → `https://blyxt.<account>.workers.dev/:path*`.

Published items are permanent by protocol: never delete rows from `items` or `versions`.
