import { afterEach, expect, test } from "bun:test";
import { itemDocument } from "../src/blyg";
import { MAX_MEDIA } from "../src/media";
import { serveBlyg } from "../src/serve";
import { changelog, getItem } from "../src/store";
import { handleUpdate, type TgMessage } from "../src/telegram";
import { d1 } from "./d1";

const SITE = { origin: "https://me.example/blyg/", title: "me", subtitle: "", author: { name: "me", url: "https://me.example/" } };
const CFG = { token: "t", chatId: -100, pubTopicId: 2, subTopicId: 3, ownerId: 1 };
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

// a Telegram that hands over each file_id's bytes, counting downloads, and records the bot's replies
function telegram(files: Record<string, Uint8Array<ArrayBuffer>> = { big: JPEG, other: new Uint8Array([0xff, 0xd8, 9, 0xff, 0xd9]) }) {
  const replies: string[] = [];
  const downloads: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: `photos/${JSON.parse(String(init?.body)).file_id}.jpg` } });
    const file = url.match(/\/file\/bott\/photos\/(\w+)\.jpg$/)?.[1];
    if (file) { downloads.push(file); return new Response(files[file]); }
    if (url.endsWith("/sendMessage")) replies.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true, result: { message_id: 900 } });
  }) as typeof fetch;
  return { replies, downloads };
}
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const sizes = (id = "big", size = 9) => [
  { file_id: "small", file_unique_id: "u-small", width: 90, height: 90, file_size: 3 },
  { file_id: id, file_unique_id: `u-${id}`, width: 1280, height: 960, file_size: size },
];
let nextId = 1;
async function photo(db: ReturnType<typeof d1>, extra: Partial<TgMessage> = {}, edit?: number) {
  const message: TgMessage = { message_id: edit ?? nextId++, message_thread_id: 2, from: { id: 1 }, chat: { id: -100 }, photo: sizes(), ...extra };
  const after = await handleUpdate(edit ? { update_id: nextId++, edited_message: message } : { update_id: nextId++, message }, db, SITE, CFG);
  await after?.();
  return message.message_id;
}
const only = (db: ReturnType<typeof d1>) => (db.sqlite.query("SELECT id FROM items").get() as { id: string }).id;
const doc = async (db: ReturnType<typeof d1>, id = only(db)) => itemDocument(SITE, (await getItem(db, id))!, await changelog(db, id));
const sha = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

test("a photo publishes as a fragment: its image above the caption, stored by its hash and listed in media", async () => {
  const db = d1();
  const { replies, downloads } = telegram();
  await photo(db, { caption: "alt: a hibiscus\nmorning light" });
  const path = `media/${await sha(JPEG)}.jpg`;
  const d = await doc(db);
  expect(d.kind).toBe("fragment");
  // relative in the source, so it follows the blyg if it moves; absolute in the bake (§5.2)
  expect(d.content_md).toBe(`![a hibiscus](${path})\n\nmorning light`);
  expect(d.content_html).toContain(`<img src="${SITE.origin}${path}" alt="a hibiscus">`);
  expect(d.media).toEqual([{ url: path, mime: "image/jpeg", alt: "a hibiscus" }]);
  expect(replies[0]).toStartWith("published fragment v1 → https://me.example/blyg/f/");
  // the largest size, fetched once
  expect(downloads).toEqual(["big"]);

  const res = await serveBlyg(new Request(SITE.origin + path), db, SITE, path);
  expect(res.headers.get("content-type")).toBe("image/jpeg");
  expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
  const again = await serveBlyg(new Request(SITE.origin + path, { headers: { "if-none-match": `"${await sha(JPEG)}"` } }), db, SITE, path);
  expect(again.status).toBe(304);
  for (const missing of [`media/${"0".repeat(64)}.jpg`, path.replace(".jpg", ".png")]) expect((await serveBlyg(new Request(SITE.origin + missing), db, SITE, missing)).status).toBe(404);
});

test("a photo with no caption is just its image; a retried update publishes once", async () => {
  const db = d1();
  const { downloads } = telegram();
  const update = { update_id: 1, message: { message_id: 77, message_thread_id: 2, from: { id: 1 }, chat: { id: -100 }, photo: sizes() } as TgMessage };
  await (await handleUpdate(update, db, SITE, CFG))?.();
  await (await handleUpdate(update, db, SITE, CFG))?.();
  expect(db.sqlite.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 1 });
  expect((await doc(db)).content_md).toBe(`![](media/${await sha(JPEG)}.jpg)`);
  expect(downloads).toEqual(["big"]);
});

test("editing the caption keeps the stored photo; swapping the photo stores the new one beside the old", async () => {
  const db = d1();
  const { replies, downloads } = telegram();
  const post = await photo(db, { caption: "first" });
  await photo(db, { caption: "second" }, post);
  expect(replies.at(-1)).toStartWith("held v2: what changed?");
  await photo(db, { caption: "second", photo: sizes("other") }, post);
  expect(downloads).toEqual(["big", "other"]);
  const old = `media/${await sha(JPEG)}.jpg`;
  // both stay served: v1 still shows the first
  expect(db.sqlite.query("SELECT COUNT(*) AS n FROM media").get()).toEqual({ n: 2 });
  expect((await serveBlyg(new Request(SITE.origin + old), db, SITE, old)).status).toBe(200);
});

test("a photo that quotes is a thread; an album, or a photo too large to store, isn't published", async () => {
  const db = d1();
  const { replies } = telegram();
  const first = await photo(db, { caption: "a dosa pan" });
  await photo(db, { caption: "the same pan, later", reply_to_message: { message_id: first, chat: { id: -100 }, from: { id: 1 } } });
  const kinds = db.sqlite.query("SELECT kind FROM items ORDER BY created, rowid").all();
  expect(kinds).toEqual([{ kind: "fragment" }, { kind: "thread" }]);
  expect(replies[1]).toStartWith("published thread v1 → https://me.example/blyg/t/");

  await photo(db, { media_group_id: "g1" });
  await photo(db, { media_group_id: "g1", caption: "two pans" });
  await photo(db, { photo: [{ file_id: "huge", file_unique_id: "u-huge", width: 4000, height: 3000, file_size: MAX_MEDIA + 1 }] });
  expect(replies.slice(2)).toEqual(["not published: send one photo per post (albums aren't supported yet)", "not published: the photo is too large to store"]);
  expect(db.sqlite.query("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 2 });
});

test("a withdrawn photo post lists no media, and its image stays served for the versions that showed it", async () => {
  const db = d1();
  telegram();
  const post = await photo(db, { caption: "gone soon" });
  const message: TgMessage = { message_id: nextId++, message_thread_id: 2, from: { id: 1 }, chat: { id: -100 }, text: "/withdraw", reply_to_message: { message_id: post, chat: { id: -100 }, from: { id: 1 } } };
  await (await handleUpdate({ update_id: nextId++, message }, db, SITE, CFG))?.();
  expect((await doc(db)).media).toEqual([]);
  const path = `media/${await sha(JPEG)}.jpg`;
  expect((await serveBlyg(new Request(SITE.origin + path), db, SITE, path)).status).toBe(200);
});

test("a caption's [TK]impyrt is stripped and marked like any post's", async () => {
  const db = d1();
  telegram();
  await photo(db, { caption: "alt: a chart\nmine, then [TK]impyrt claude=its gloss[/TK]" });
  const d = await doc(db);
  expect(d.content_md).toBe(`![a chart](media/${await sha(JPEG)}.jpg)\n\nmine, then its gloss`);
  expect(d.content_html).toContain('mine, then <span class="blyg-tk-gen">its gloss</span>');
  expect(d.generated).toEqual([{ sources: [], model: "claude" }]);
});
