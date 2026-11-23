import { afterEach, expect, test } from "bun:test";
import { contentHash, itemDocument } from "../src/blyg";
import { compose } from "../src/compose";
import { handleDraftRequest } from "../src/drafts";
import { changelog, getItem } from "../src/store";
import { handleUpdate, type TgMessage } from "../src/telegram";
import { d1 } from "./d1";

const SITE = { origin: "https://me.example/blyg/", title: "me", subtitle: "", author: { name: "me", url: "https://me.example/" } };
const CFG = { token: "t", chatId: -100, pubTopicId: 2, subTopicId: 3, ownerId: 1 };

function bot() {
  const replies: string[] = [];
  globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
    replies.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true, result: { message_id: 900 + replies.length } });
  }) as typeof fetch;
  return replies;
}
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

let nextId = 1;
async function send(db: ReturnType<typeof d1>, text: string, edit?: number, extra: Partial<TgMessage> = {}) {
  const message: TgMessage = { message_id: edit ?? nextId++, message_thread_id: 2, from: { id: 1 }, chat: { id: -100 }, text, ...extra };
  const after = await handleUpdate(edit ? { update_id: nextId++, edited_message: message } : { update_id: nextId++, message }, db, SITE, CFG);
  await after?.();
  return message.message_id;
}
const only = (db: ReturnType<typeof d1>) => (db.sqlite.query("SELECT id FROM items").get() as { id: string }).id;
const doc = async (db: ReturnType<typeof d1>) => itemDocument(SITE, (await getItem(db, only(db)))!, await changelog(db, only(db)));
const composed = async (src: string) => {
  const c = await compose(d1(), SITE.origin, src);
  if (!c.ok) throw new Error(c.error);
  return c;
};
const refused = async (src: string) => {
  const c = await compose(d1(), SITE.origin, src);
  return c.ok ? null : c.error;
};

test("pasted paragraphs publish bare, marked as one generated block, with the model you named", async () => {
  const db = d1();
  const replies = bot();
  await send(db, "my take first\n\n[TK]impyrt claude-sonnet-5=Feeds are rivers.\n\nThey carry silt.[/TK]\n\nand back to me");
  const d = await doc(db);
  expect(d.content_md).toBe("my take first\n\nFeeds are rivers.\n\nThey carry silt.\n\nand back to me");
  expect(d.content_hash).toBe(await contentHash(d.content_md));
  expect(d.content_html).toBe('<p>my take first</p>\n<div class="blyg-tk-gen">\n<p>Feeds are rivers.</p>\n<p>They carry silt.</p>\n</div>\n<p>and back to me</p>\n');
  expect(d.generated).toEqual([{ sources: [], model: "claude-sonnet-5" }]);
  // the authoring grammar never reaches the wire (§5.7)
  expect(JSON.stringify(d)).not.toContain("[TK]");
  expect(replies[0]).toStartWith("published thread v1");
});

test("an inline span wraps in a <span>; each span is its own entry; [=] works like =", async () => {
  const c = await composed("I asked, and got [TK]impyrt=a *crisp* answer[/TK] that I like.\n\n[TK]impyrt[=]Second = pasted.[/TK]");
  expect(c.md).toBe("I asked, and got a *crisp* answer that I like.\n\nSecond = pasted.");
  expect(c.html).toBe('<p>I asked, and got <span class="blyg-tk-gen">a <em>crisp</em> answer</span> that I like.</p>\n<div class="blyg-tk-gen">\n<p>Second = pasted.</p>\n</div>\n');
  expect(c.generated).toEqual([{ sources: [] }, { sources: [] }]);
  // in code it's an example of the grammar, published as written
  const code = await composed("write `[TK]impyrt=text[/TK]` to mark pasted text");
  expect([code.md, code.generated]).toEqual(["write `[TK]impyrt=text[/TK]` to mark pasted text", []]);
});

test("a malformed or non-impyrt scope is refused, and so is a quote inside one", async () => {
  expect(await refused("[TK]impyrt=no end")).toBe("a [TK] has no [/TK] to close it");
  expect(await refused("[TK]summarize my week[/TK]")).toBe("blyxt runs no model, so the only [TK] it publishes is [TK]impyrt=<pasted text>[/TK]");
  expect(await refused("[TK]impyrt=a [TK]impyrt=b[/TK][/TK]")).toBe("[TK] scopes can't nest");
  expect(await refused("[TK]impyrt=  [/TK]")).toBe("a [TK]impyrt scope has no pasted text");
  expect(await refused("so [TK]impyrt=one\n\ntwo[/TK] inline")).toBe("pasted paragraphs need [TK] and [/TK] on their own, with a blank line before and after");
  expect(await refused("*half [TK]impyrt=in* and out[/TK]")).toBe("pasted text has to start and end outside *emphasis* and links");
  expect(await refused("[TK]impyrt=see\n![[7c9wk2mhq0v3xj8tn5rzfd41bg]]\nok[/TK]")).toBe("a quote can't sit inside [TK]impyrt: put the ![[id]] line outside it");
  const db = d1();
  const replies = bot();
  await send(db, "[TK]make this better[/TK]");
  expect(replies[0]).toBe("not published: blyxt runs no model, so the only [TK] it publishes is [TK]impyrt=<pasted text>[/TK]. fix it and send it again");
});

test("edits read the marks in your message again: the same words are no new version, a change keeps the disclosure", async () => {
  const db = d1();
  const replies = bot();
  const post = await send(db, "intro\n\n[TK]impyrt=The pasted part.[/TK]");
  // Telegram resends an unchanged edit: the stripped words match, so nothing is held
  await send(db, "intro\n\n[TK]impyrt=The pasted part.[/TK]", post);
  expect(replies).toHaveLength(1);
  await send(db, "a sharper intro\n\n[TK]impyrt=The pasted part.[/TK]", post);
  expect(replies.at(-1)).toStartWith("held v2: what changed?");
  await send(db, "sharpened the intro", undefined, { reply_to_message: { message_id: 902, chat: { id: -100 }, from: { id: 0 } } });
  const d = await doc(db);
  expect([d.version, d.content_md, d.generated]).toEqual([2, "a sharper intro\n\nThe pasted part.", [{ sources: [] }]]);
  expect(d.content_html).toContain('<div class="blyg-tk-gen">\n<p>The pasted part.</p>\n</div>');
});

test("marking words already published, with no other change, says the marks didn't take", async () => {
  const db = d1();
  const replies = bot();
  const post = await send(db, "intro\n\nThe pasted part.");
  await send(db, "intro\n\n[TK]impyrt=The pasted part.[/TK]", post);
  expect(replies.at(-1)).toBe("edit not published: the words match v1, so its [TK]impyrt marks can't change what it discloses yet. change the words too, or send it as a new post");
  expect((await doc(db)).version).toBe(1);
});

test("a post that opens with a pasted block isn't rebuilt whole-generated by /republish <id>", async () => {
  const db = d1();
  const replies = bot();
  const post = await send(db, "[TK]impyrt claude=Pasted paragraph.[/TK]\n\nMy own words.");
  expect((await doc(db)).content_html).toBe('<div class="blyg-tk-gen">\n<p>Pasted paragraph.</p>\n</div>\n<p>My own words.</p>\n');
  await send(db, "/withdraw", undefined, { reply_to_message: { message_id: post, chat: { id: -100 }, from: { id: 1 } } });
  await send(db, `/republish ${only(db)}`);
  expect(replies.at(-1)).toStartWith("not republished: its pasted AI text was marked from your message");
  expect((await doc(db)).kind).toBe("withdrawn");
});

test("/republish brings pasted spans back from your message, never from the stored words alone", async () => {
  const db = d1();
  const replies = bot();
  const post = await send(db, "mine\n\n[TK]impyrt=pasted[/TK]");
  const reply = (text: string, to: number, from = 1, quoted?: string) => send(db, text, undefined, { reply_to_message: { message_id: to, chat: { id: -100 }, from: { id: from }, ...(quoted ? { text: quoted } : {}) } });
  await reply("/withdraw", post);
  // named by id, there's no message to read the marks from
  await send(db, `/republish ${only(db)}`);
  expect(replies.at(-1)).toBe("not republished: its pasted AI text was marked from your message. reply /republish to that message, so blyxt can read its [TK]impyrt again");
  await reply("/republish", post, 1, "mine\n\n[TK]impyrt=pasted[/TK]");
  const d = await doc(db);
  expect([d.version, d.content_md, d.generated]).toEqual([3, "mine\n\npasted", [{ sources: [] }]]);
});

test("a draft may carry impyrt spans, unless it's marked generated whole", async () => {
  const db = d1();
  const replies = bot();
  const submit = (body: unknown) => handleDraftRequest(new Request("https://w.example/api/drafts", { method: "POST", headers: { authorization: "Bearer k" }, body: JSON.stringify(body) }), db, SITE, CFG, "k");
  const whole = await submit({ content_md: "[TK]impyrt=x[/TK]", generated: { model: "m" } });
  expect(((await whole.json()) as { error: string }).error).toBe("a generated draft is marked as generated whole, so it can't also mark [TK]impyrt spans");
  const ok = await submit({ content_md: "mine\n\n[TK]impyrt gpt-5=theirs[/TK]" });
  const { message_id } = (await ok.json()) as { message_id: number };
  await send(db, "/publish", undefined, { reply_to_message: { message_id, chat: { id: -100 }, from: { id: 0 } } });
  const d = await doc(db);
  expect([d.content_md, d.generated]).toEqual(["mine\n\ntheirs", [{ sources: [], model: "gpt-5" }]]);
  expect(d.content_html).toBe('<p>mine</p>\n<div class="blyg-tk-gen">\n<p>theirs</p>\n</div>\n');
  expect(replies.at(-1)).toStartWith("published thread v1");
});
