import { contentHash, generatedBlock, newId, now, type AuthoredKind, type Generated, type Item, type Kind, type Link, type StubOf, type Transclusion, type Version } from "./blyg";

export async function listItems(db: D1Database) {
  const { results } = await db.prepare("SELECT * FROM items ORDER BY updated DESC, id").all<Item>();
  return results;
}

export const getItem = (db: D1Database, id: string) =>
  db.prepare("SELECT * FROM items WHERE id = ?").bind(id).first<Item>();

export async function changelog(db: D1Database, id: string) {
  const { results } = await db
    .prepare("SELECT item_id, version, kind, at, note, pinned, note_generated FROM versions WHERE item_id = ? ORDER BY version")
    .bind(id)
    .all<Version>();
  return results;
}

// a withdrawn item contributes only its withdrawal event (§7)
export async function recentEvents(db: D1Database, limit: number) {
  const { results } = await db
    .prepare(`SELECT v.item_id, v.version, v.kind, v.at, v.note, v.pinned FROM versions v JOIN items i ON i.id = v.item_id
      WHERE i.kind != 'withdrawn' OR v.version = i.version ORDER BY v.at DESC, v.version DESC LIMIT ?`)
    .bind(limit)
    .all<Version>();
  return results;
}

export async function lastUpdated(db: D1Database) {
  const row = await db.prepare("SELECT MAX(updated) AS u FROM items").first<{ u: string | null }>();
  return row?.u ?? "1970-01-01T00:00:00Z";
}

export const itemForMessage = (db: D1Database, chatId: number, messageId: number) =>
  db.prepare("SELECT item_id, prefix FROM tg_messages WHERE chat_id = ? AND message_id = ?").bind(chatId, messageId).first<{ item_id: string; prefix: string | null }>();

// what a publish event says; html and transclusions come from compose(), which resolves and bakes;
// generated is the provenance of a machine-generated body (§5.7)
// links are the [[id]] links compose() resolved (§10.3a)
// spans: html already marks each generated span ([TK]impyrt); otherwise a generated body is marked whole
export type Content = { md: string; html: string; transclusions: Transclusion[]; links?: Link[]; generated?: Generated[]; spans?: boolean; stubOf?: StubOf };
const EMPTY: Content = { md: "", html: "", transclusions: [] };

// threads record their transclusions on every version; fragments never carry the key (§10.3)
const transclusionsOf = (kind: AuthoredKind, c: Content) => (kind === "thread" ? JSON.stringify(c.transclusions) : null);
// version agreement (§10.6): when the body quotes the stub's target, stub_of names the version baked
// (an own-origin quote carries no origin, so it matches by id)
function stubJson(stub: StubOf | null | undefined, c: Content) {
  if (!stub) return null;
  const baked = c.transclusions.find((t) => t.id === stub.id && (!t.origin || t.origin === stub.origin));
  return JSON.stringify(baked ? { ...stub, version: baked.version } : stub);
}

const linksOf = (c: Content) => (c.links?.length ? JSON.stringify(c.links) : null);
const generatedOf = (c: Content) => (c.generated?.length ? JSON.stringify(c.generated) : null);
// a generated body is marked in content_html too (§5.7)
const htmlOf = (c: Content) => (c.generated?.length && !c.spans ? generatedBlock(c.html) : c.html);

// new item at v1, linked to the Telegram message that wrote it (and the quote blyxt prefixed, for a reply)
export async function publishNew(db: D1Database, kind: AuthoredKind, c: Content, source: { chatId: number; messageId: number; prefix?: string }) {
  const at = now();
  const item: Item = {
    id: newId(),
    kind,
    authored_kind: kind,
    created: at,
    updated: at,
    version: 1,
    content_md: c.md,
    content_html: htmlOf(c),
    content_hash: await contentHash(c.md),
    transclusions: transclusionsOf(kind, c),
    generated: generatedOf(c),
    stub_of: kind === "thread" && c.stubOf ? stubJson(c.stubOf, c) : null,
    links: linksOf(c),
  };
  await db.batch([
    db.prepare("INSERT INTO items (id, kind, authored_kind, created, updated, version, content_md, content_html, content_hash, transclusions, generated, stub_of, links) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(item.id, item.kind, item.authored_kind, item.created, item.updated, item.version, item.content_md, item.content_html, item.content_hash, item.transclusions, item.generated, item.stub_of, item.links),
    db.prepare("INSERT INTO versions (item_id, version, kind, at, note, content_md, content_html, content_hash, transclusions, generated, stub_of, links) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)")
      .bind(item.id, 1, item.kind, at, item.content_md, item.content_html, item.content_hash, item.transclusions, item.generated, item.stub_of, item.links),
    db.prepare("INSERT INTO tg_messages (chat_id, message_id, item_id, prefix) VALUES (?, ?, ?, ?)")
      .bind(source.chatId, source.messageId, item.id, source.prefix ?? null),
  ]);
  return item;
}

// the next version of an item; the WHERE version guard and the versions primary key make a racing publish fail whole
async function bump(db: D1Database, item: Item, kind: Kind, c: Content, note: string | null, noteGenerated = false) {
  const at = now();
  // a stub stays one: set at creation, kept through edits, omitted by the endcap and restored by a republish (§10.6)
  const stub = kind === "withdrawn" ? null : c.stubOf ?? (item.stub_of ? (JSON.parse(item.stub_of) as StubOf) : await lastStub(db, item.id));
  const next: Item = {
    ...item,
    kind,
    updated: at,
    version: item.version + 1,
    content_md: c.md,
    content_html: htmlOf(c),
    content_hash: await contentHash(c.md),
    // a withdrawn thread's endcap carries [] (§9)
    transclusions: transclusionsOf(item.authored_kind, c),
    generated: generatedOf(c),
    stub_of: stub ? stubJson(stub, c) : null,
    // an endcap's content is EMPTY, so it carries none (§10.3a)
    links: linksOf(c),
  };
  await db.batch([
    db.prepare("UPDATE items SET kind = ?, updated = ?, version = ?, content_md = ?, content_html = ?, content_hash = ?, transclusions = ?, generated = ?, stub_of = ?, links = ? WHERE id = ? AND version = ?")
      .bind(next.kind, next.updated, next.version, next.content_md, next.content_html, next.content_hash, next.transclusions, next.generated, next.stub_of, next.links, item.id, item.version),
    db.prepare("INSERT INTO versions (item_id, version, kind, at, note, note_generated, content_md, content_html, content_hash, transclusions, generated, stub_of, links) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(item.id, next.version, next.kind, at, note, note && noteGenerated ? 1 : 0, next.content_md, next.content_html, next.content_hash, next.transclusions, next.generated, next.stub_of, next.links),
  ]);
  return next;
}

// the stub_of a withdrawn item last carried, so a republish is still the stub it was
export async function lastStub(db: D1Database, id: string) {
  const row = await db.prepare("SELECT stub_of FROM versions WHERE item_id = ? AND stub_of IS NOT NULL ORDER BY version DESC LIMIT 1").bind(id).first<{ stub_of: string }>();
  return row ? (JSON.parse(row.stub_of) as StubOf) : null;
}

// next version of a published item; null when the text didn't change or the item is withdrawn
// (a thread re-resolves on every publish, so unchanged text is still unchanged content: snapshots refresh on the next edit)
// Every edit's version carries a changelog note: the one queued by /note, else one auto writes from the version it
// replaces (marked generated). With neither, the edit is held unpublished until the owner writes one (held: true)
export type Edited =
  | { item: Item; note: string; generated: boolean; held?: undefined }
  | { held: { id: number; version: number; asked: boolean }; item?: undefined };

export async function publishEdit(db: D1Database, id: string, c: Content, chatId: number, auto?: (before: string) => Promise<string | null>): Promise<Edited | null> {
  const item = await getItem(db, id);
  if (!item || item.kind === "withdrawn") return null;
  // edited back to what's published: nothing to publish, and nothing left to hold
  if (item.content_md === c.md) {
    await db.prepare("UPDATE held_edits SET state = 'dropped' WHERE item_id = ? AND state = 'held'").bind(id).run();
    return null;
  }
  const queued = await pendingNote(db, id);
  const note = queued ?? (auto ? await auto(item.content_md) : null);
  if (!note) return { held: await hold(db, item, c, chatId) };
  const generated = !queued;
  const next = await bump(db, item, item.kind, c, note, generated);
  if (queued) await clearNote(db, id);
  await db.prepare("UPDATE held_edits SET state = 'dropped' WHERE item_id = ? AND state = 'held'").bind(id).run();
  return { item: next, note, generated };
}

export type Held = { id: number; item_id: string; base_version: number; content: string; chat_id: number; ask_message_id: number | null; state: string };

// one held edit per post: a later edit replaces the text it holds; returns whether it was already asked about
async function hold(db: D1Database, item: Item, c: Content, chatId: number) {
  const content = JSON.stringify({ md: c.md, html: c.html, transclusions: c.transclusions, links: c.links ?? [], ...(c.generated?.length ? { generated: c.generated, spans: c.spans } : {}) });
  const held = await heldFor(db, item.id);
  if (held && held.base_version === item.version) {
    await db.prepare("UPDATE held_edits SET content = ?, at = ? WHERE id = ?").bind(content, now(), held.id).run();
    return { id: held.id, version: item.version + 1, asked: !!held.ask_message_id };
  }
  if (held) await db.prepare("UPDATE held_edits SET state = 'dropped' WHERE id = ?").bind(held.id).run();
  const row = await db.prepare("INSERT INTO held_edits (item_id, base_version, content, chat_id, at) VALUES (?, ?, ?, ?, ?) RETURNING id")
    .bind(item.id, item.version, content, chatId, now()).first<{ id: number }>();
  return { id: row!.id, version: item.version + 1, asked: false };
}

export const heldFor = (db: D1Database, id: string) =>
  db.prepare("SELECT * FROM held_edits WHERE item_id = ? AND state = 'held' ORDER BY id DESC LIMIT 1").bind(id).first<Held>();

// the hold blyxt asked about in this message, whatever became of it
export const heldForAsk = (db: D1Database, chatId: number, messageId: number) =>
  db.prepare("SELECT * FROM held_edits WHERE chat_id = ? AND ask_message_id = ?").bind(chatId, messageId).first<Held>();

export const askedAbout = (db: D1Database, heldId: number, messageId: number) =>
  db.prepare("UPDATE held_edits SET ask_message_id = ? WHERE id = ?").bind(messageId, heldId).run();

// a held edit nobody writes a note for is dropped after this long (each edit restarts it): the post stays as published
export const HOLD_MINUTES = 60;

// drop the holds that waited too long, returning them so their questions can say so
export async function expireHolds(db: D1Database) {
  const cutoff = new Date(Date.now() - HOLD_MINUTES * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const { results } = await db.prepare("UPDATE held_edits SET state = 'dropped' WHERE state = 'held' AND at <= ? RETURNING *").bind(cutoff).all<Held>();
  return results;
}

export const dropHeld = (db: D1Database, held: Held) => db.prepare("UPDATE held_edits SET state = 'dropped' WHERE id = ? AND state = 'held'").bind(held.id).run();

// a held edit becomes the next version with the owner's note; null (and dropped) when the post moved on since
export async function publishHeld(db: D1Database, held: Held, note: string) {
  const item = await getItem(db, held.item_id);
  if (!item || item.kind === "withdrawn" || item.version !== held.base_version) {
    await db.prepare("UPDATE held_edits SET state = 'dropped' WHERE id = ?").bind(held.id).run();
    return null;
  }
  // claim it first, so a hold the cron drops in the same instant is never both published and called dropped
  const claimed = await db.prepare("UPDATE held_edits SET state = 'published' WHERE id = ? AND state = 'held' RETURNING id").bind(held.id).first();
  if (!claimed) return null;
  let next: Item;
  try {
    next = await bump(db, item, item.kind, JSON.parse(held.content) as Content, note);
  } catch (e) {
    await db.prepare("UPDATE held_edits SET state = 'held' WHERE id = ?").bind(held.id).run();
    throw e;
  }
  await clearNote(db, item.id);
  return next;
}

// a queued note waits this long for the edit it describes
export const NOTE_MINUTES = 60;

export const queueNote = (db: D1Database, id: string, note: string) =>
  db.prepare("INSERT INTO pending_notes (item_id, note, at) VALUES (?, ?, ?) ON CONFLICT (item_id) DO UPDATE SET note = excluded.note, at = excluded.at")
    .bind(id, note, now()).run();

export const clearNote = (db: D1Database, id: string) => db.prepare("DELETE FROM pending_notes WHERE item_id = ?").bind(id).run();

export async function pendingNote(db: D1Database, id: string) {
  const row = await db.prepare("SELECT note, at FROM pending_notes WHERE item_id = ?").bind(id).first<{ note: string; at: string }>();
  if (!row) return null;
  if (Date.parse(row.at) > Date.now() - NOTE_MINUTES * 60_000) return row.note;
  await clearNote(db, id);
  return null;
}

// a revision draft's publish: the next version, with a note; null when the post is withdrawn or moved past base
export async function revise(db: D1Database, id: string, base: number, c: Content, note: string | null, noteGenerated: boolean) {
  const item = await getItem(db, id);
  if (!item || item.kind === "withdrawn" || item.version !== base) return null;
  return bump(db, item, item.kind, c, note, noteGenerated);
}

// the endcap (§9): a version bump with the content emptied; the page and changelog stay
// returns null when the item is already withdrawn
export async function withdraw(db: D1Database, id: string, note: string | null) {
  const item = await getItem(db, id);
  if (!item || item.kind === "withdrawn") return null;
  return bump(db, item, "withdrawn", EMPTY, note);
}

// the last content a withdrawn item published, and its provenance, to bring it back with
export const lastContent = (db: D1Database, id: string) =>
  db.prepare("SELECT content_md, content_html, generated FROM versions WHERE item_id = ? AND kind != 'withdrawn' ORDER BY version DESC LIMIT 1").bind(id).first<{ content_md: string; content_html: string; generated: string | null }>();

// a withdrawn item returns under its id: vN+1 with its authored kind (§9); null unless it is withdrawn
export async function republish(db: D1Database, id: string, c: Content, note: string | null, noteGenerated = false) {
  const item = await getItem(db, id);
  if (!item || item.kind !== "withdrawn") return null;
  return bump(db, item, item.authored_kind, c, note, noteGenerated);
}

export type PinnedVersion = Version & { content_md: string; content_html: string; content_hash: string; transclusions: string | null; generated: string | null; stub_of: string | null; links: string | null };

// a pinned version's content, or null: unpinned history is never served (§8)
export const getPinned = (db: D1Database, id: string, version: number) =>
  db.prepare("SELECT * FROM versions WHERE item_id = ? AND version = ? AND pinned = 1").bind(id, version).first<PinnedVersion>();

// pins are irrevocable and emit no feed event; updated stays the latest changelog entry's time (§5.3, §7, §8)
export async function pin(db: D1Database, id: string, version: number) {
  const row = await db.prepare("SELECT kind, pinned FROM versions WHERE item_id = ? AND version = ?").bind(id, version).first<{ kind: string; pinned: number }>();
  if (!row) return "no such version" as const;
  if (row.kind === "withdrawn") return "endcap" as const;
  if (row.pinned) return "already" as const;
  await db.prepare("UPDATE versions SET pinned = 1 WHERE item_id = ? AND version = ?").bind(id, version).run();
  return "pinned" as const;
}
