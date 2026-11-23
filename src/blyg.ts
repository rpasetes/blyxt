// Blygger 0.4 wire surface: ids, rendering, and the static documents.
// Spec: https://blygger.org/spec/0.4/ (living text: blygger/blygger-spec docs/protocol-v0.4.md)
import { Marked, Tokenizer, type Token, type Tokens } from "marked";
import { decode } from "./tghtml";

export type Kind = "fragment" | "thread" | "withdrawn";
export type AuthoredKind = Exclude<Kind, "withdrawn">;

export type Site = {
  origin: string;
  title: string;
  subtitle: string;
  // the publication identity (§6.1); avatar is origin-relative, served from public/
  author: { name: string; url: string; bio?: string; avatar?: string; links?: { label: string; url: string }[] };
  // the HTML pages' menu, read from D1 when a page is served; never in a document
  menu?: Menu;
};

export type Rolled = { title: string; xmlUrl: string; htmlUrl?: string };
export type Menu = { blogroll: Rolled[]; pages: { label: string; url: string }[]; collections: { name: string; url: string; count: number }[] };

export type Item = {
  id: string;
  kind: Kind;
  authored_kind: AuthoredKind;
  created: string;
  updated: string;
  version: number;
  content_md: string;
  content_html: string;
  content_hash: string;
  // threads only: JSON of the transclusions baked into this version (§10.3)
  transclusions?: string | null;
  // JSON of the generated[] entries this version disclosed, or null (§5.7)
  generated?: string | null;
  // threads only: JSON of the stub_of reference this version responds to, or null (§10.6)
  stub_of?: string | null;
  // JSON of the links[] this version resolved from [[id]] links, or null when it has none (§10.3a)
  links?: string | null;
};

// the human half of a citation, frozen when the reference was made (§5.9)
export type Cited = { source?: string; author?: string; excerpt?: string; url?: string; retrieved: string };
// a stub's one target (§10.6): origin always, even our own, because a citation is absolute
export type StubOf = { origin: string; id: string; version: number; cited?: Cited };

// one machine-generated span's provenance (§5.7), never instruction text. A source is a reference (§5.9):
// origin omitted for our own posts, present for another blyg's (0.4), with its cited frozen when drawn on
export type Generated = {
  sources: { id: string; version: number; origin?: string; cited?: Cited }[];
  model?: string;
  at?: string;
};

// a disclosed [[id]] link (§10.3a): a page, not a version, so no version, cited or selector; origin only for remote targets
export type Link = { id: string; origin?: string };

// a reference to the exact version a thread baked (§10.3); origin only for remote sources
export type Transclusion = {
  id: string;
  version: number;
  origin?: string;
  selector?: { exact: string; prefix?: string; suffix?: string };
};

export type Version = {
  item_id: string;
  version: number;
  kind: Kind;
  at: string;
  note: string | null;
  pinned: number;
  // the client wrote the note, not the author (§5.2)
  note_generated?: number;
};

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const ID_RE = /^[0-9a-hjkmnp-tv-z]{26}$/;
export const FEED_WINDOW = 50;
// fragments SHOULD stay within 2,000 characters; threads have no cap (§5.3, §10.5)
export const FRAGMENT_CAP = 2000;
export const overCap = (md: string) => [...md].length > FRAGMENT_CAP;
export const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

// 26 chars of Crockford base32 over 128 random bits (§5.1)
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let id = "";
  for (let i = 0; i < 26; i++) {
    id = ALPHABET[Number(n & 31n)] + id;
    n >>= 5n;
  }
  return id;
}

export async function contentHash(md: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(md));
  return "sha256:" + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// [[id]] is a plain internal link; ![[id]] and [[id@vN]] inline are inert text (§10.1).
// Either form may carry the author's label after a pipe, up to ]]: [[id | text]] (0.4, #70)
const LABEL = String.raw`(?:[ \t]*\|((?:(?!\]\])[^\n])*))?`;
const LINK = new RegExp(String.raw`^(!?)\[\[([0-9a-z]{26})(@v\d+)?${LABEL}\]\]`);
// a line that is only ![[id]] is a transclusion directive; blank lines after it detach a following blockquote
const DIRECTIVE = new RegExp(String.raw`^[ \t]*!\[\[([0-9a-z]{26})(@v\d+)?${LABEL}\]\][ \t]*(?:\n|$)((?:[ \t]*\n)*)`);
const DIRECTIVE_LINE = new RegExp(String.raw`(^|\n)[ \t]*!\[\[[0-9a-z]{26}(@v\d+)?${LABEL}\]\][ \t]*(\n|$)`);
// a whole line that is a directive (or the reserved @vN form)
const DIRECTIVE_ONLY = new RegExp(String.raw`^[ \t]*!\[\[[0-9a-z]{26}(@v\d+)?${LABEL}\]\][ \t]*$`);
// whitespace around the pipe is trimmed, and an empty label is no label
const labelOf = (raw: string | undefined) => raw?.trim() || undefined;
type LinkToken = { type: "blygLink"; raw: string; id: string; live: boolean; label?: string };
type DirectiveToken = { type: "blygDirective"; raw: string; id: string; versioned: boolean; detached: boolean; live?: boolean; selection?: string; label?: string };
export type LinkTarget = { url: string; label: string };
// what a directive bakes: the source's html at the version the publisher holds (§10.2)
export type Snapshot = { version: number; html: string; origin?: string; cited?: Cited };
type Context = { links: Map<string, LinkTarget>; quotes: Map<string, Snapshot> };

// set synchronously around each parse, so concurrent requests never see each other's context
let context: Context = { links: new Map(), quotes: new Map() };

// how many blockquotes the tokenizer is inside
let quoteDepth = 0;

// chat text is plain text: raw HTML is shown, never interpreted; line breaks are kept
const md = new Marked({
  breaks: true,
  tokenizer: {
    // a directive line is never a blockquote's lazy continuation: the grammar reads it before markdown does, so it
    // ends the selection above it (§10.1). Lines of the quote itself start with ">", so only lazy lines can match
    // only at the top: inside a quote the ">" is already stripped, and "> ![[id]]" is no directive line
    blockquote(src: string) {
      const lines = src.split("\n");
      const end = quoteDepth ? -1 : lines.findIndex((l, n) => n > 0 && DIRECTIVE_ONLY.test(l));
      const cut = end < 0 ? src : lines.slice(0, end).join("\n") + "\n";
      quoteDepth++;
      try {
        return Tokenizer.prototype.blockquote.call(this, cut) as Tokens.Blockquote | undefined;
      } finally {
        quoteDepth--;
      }
    },
  },
  renderer: { html: ({ text }) => esc(text) },
  extensions: [{
    name: "blygLink",
    level: "inline",
    start: (src: string) => { const i = src.search(/!?\[\[/); return i < 0 ? undefined : i; },
    tokenizer(src: string): LinkToken | undefined {
      const m = LINK.exec(src);
      if (m) return { type: "blygLink", raw: m[0], id: m[2], live: !m[1] && !m[3], label: labelOf(m[4]) };
    },
    renderer(token) {
      const t = token as LinkToken;
      const target = t.live ? context.links.get(t.id) : undefined;
      // the author's label is the anchor text; without one, the publisher's choice
      return target ? `<a href="${esc(target.url)}">${esc(t.label ?? target.label)}</a>` : esc(t.raw);
    },
  }, {
    name: "blygDirective",
    level: "block",
    // lets a directive line interrupt a paragraph
    start: (src: string) => { const m = DIRECTIVE_LINE.exec(src); return m ? m.index + m[1].length : undefined; },
    tokenizer(src: string): DirectiveToken | undefined {
      const m = DIRECTIVE.exec(src);
      if (m) return { type: "blygDirective", raw: m[0], id: m[1], versioned: !!m[2], label: labelOf(m[3]), detached: !!m[4] };
    },
    renderer(token) {
      const t = token as DirectiveToken;
      const snap = t.live ? context.quotes.get(t.id) : undefined;
      // only top-level lines are directives; one inside a quote or list is text
      if (!snap) return `<p>${esc(t.raw.trim())}</p>\n`;
      // a label travels in the bake as the quoter's words, and nowhere else (§10.2, #81)
      const attrs = `data-blyg-id="${t.id}" data-blyg-version="${snap.version}"${snap.origin ? ` data-blyg-origin="${esc(snap.origin)}"` : ""}${t.label ? ` data-blyg-label="${esc(t.label)}"` : ""}`;
      if (t.selection === undefined) return `<blockquote class="blyg-transclusion" ${attrs}>${snap.html}</blockquote>\n`;
      return `<blockquote class="blyg-transclusion blyg-partial" ${attrs}>\n${t.selection.split("\n").map((l) => `<p>${esc(l)}</p>`).join("\n")}\n</blockquote>\n`;
    },
  }],
});

// top-level directives, in order; a blockquote attached to one (no blank line) becomes its selection
function lex(src: string) {
  const tokens = md.lexer(src);
  const directives: DirectiveToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token | DirectiveToken;
    if (t.type !== "blygDirective") continue;
    const d = t as DirectiveToken;
    d.live = true;
    const next = tokens[i + 1];
    if (!d.detached && next?.type === "blockquote") {
      d.selection = textContent(md.parser((next as Tokens.Blockquote).tokens));
      tokens.splice(i + 1, 1);
    }
    directives.push(d);
  }
  return { tokens, directives };
}

// the renderer marks a generated span (§5.7); blyxt's spans are whole bodies, so block output
export const generatedBlock = (html: string) => `<div class="blyg-tk-gen">\n${html}</div>\n`;

// every URL in content_html must be absolute: it travels to feeds, readers and other blygs (§5.2)
export function render(src: string, origin = "https://invalid./", links = new Map<string, LinkTarget>(), quotes = new Map<string, Snapshot>()) {
  context = { links, quotes };
  try {
    return absolutize(md.parser(lex(src).tokens), origin);
  } finally {
    context = { links: new Map(), quotes: new Map() };
  }
}

// §5.4's media: the images a version shows from this blyg's own store, read from its markdown, so each version
// lists its own (an image an edit drops leaves the list, and older versions keep serving it)
export const MEDIA_PATH = /^media\/([0-9a-f]{64})\.(jpg|png)$/;
export function mediaOf(src: string, origin: string) {
  const media: { url: string; mime: string; alt: string }[] = [];
  md.walkTokens(lex(src).tokens, (t) => {
    if (t.type !== "image") return;
    const { href, text } = t as Tokens.Image;
    // written relative or absolute, an image is this blyg's own media only when it resolves under its origin
    let abs = "";
    try { abs = new URL(href, origin).href; } catch { /* not a URL */ }
    const url = abs.startsWith(origin) ? abs.slice(origin.length) : "";
    const ext = url.match(MEDIA_PATH)?.[2];
    if (ext && !media.some((m) => m.url === url)) media.push({ url, mime: ext === "png" ? "image/png" : "image/jpeg", alt: text });
  });
  return media;
}

// ids named by [[id]] links outside code, one per link in document order, repeats included (§10.3a)
export function linkIds(src: string) {
  const ids: string[] = [];
  md.walkTokens(lex(src).tokens, (t) => { if (t.type === "blygLink" && (t as LinkToken).live) ids.push((t as LinkToken).id); });
  return ids;
}

// transclusion directives outside code, in order (§10.1)
export function directives(src: string) {
  return lex(src).directives.map(({ id, versioned, selection }) => ({ id, versioned, selection }));
}

// §2's text content (decision #118), what §10.2's partial check and selector.exact read: (a) script, style and
// comments go with their contents; (b) block boundaries at these elements' tags and at br and hr; (c) other tags
// stripped; (d) character references decoded; (e) whitespace collapsed within each run, the source's newlines and
// decoded ones included, and trimmed; (f) empty runs dropped; (g) runs joined by a line feed
const BOUNDARY = /<\/?(?:p|h[1-6]|li|ul|ol|dl|dt|dd|blockquote|pre|div|table|thead|tbody|tfoot|tr|td|th|figure|figcaption|section|article|aside|header|footer|details|summary|br|hr)\b[^>]*>/gi;
export function textContent(html: string) {
  return html
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .split(BOUNDARY)
    .map((run) => decode(run.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}
const cdata = (s: string) => `<![CDATA[${s.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
const rfc822 = (iso: string) => new Date(iso).toUTCString();

// the page lives where the item was authored, through withdrawal and back (§5.8, §9)
export const pagePath = (i: Pick<Item, "id" | "authored_kind">) => `${i.authored_kind === "thread" ? "t" : "f"}/${i.id}/`;

export function excerpt(md: string, n = 80) {
  const s = md.replace(/!\[\[[^\]]+\]\]/g, "").replace(/\[\[[0-9a-z]{26}[ \t]*\|([^\]\n]*)\]\]/g, "$1").replace(/^\s*>+/gm, "").replace(/[#*_`\[\]()!]/g, "").replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n).trimEnd() + "…" : s;
}

// the byline every item carries (§5.5), exactly as published so far: bio, avatar and links are the manifest's only
const byline = (site: Site) => ({ name: site.author.name, url: site.author.url });

// blogroll: whether blogroll.opml has anything to serve (§11: an empty one is a 404 and no key)
export function manifest(site: Site, updated: string, blogroll = false) {
  return {
    blyg: "0.4",
    level: 2,
    generator: "blyxt/0.2.0",
    generator_url: "https://github.com/rpasetes/blyxt",
    site: site.origin,
    title: site.title,
    author: site.author,
    feed: "feed.xml",
    items: "items/index.json",
    ...(blogroll ? { blogroll: "blogroll.opml" } : {}),
    updated,
  };
}

export function itemDocument(site: Site, item: Item, changelog: Version[]) {
  return {
    blyg: "0.4",
    id: item.id,
    kind: item.kind,
    origin: site.origin,
    page: pagePath(item),
    author: byline(site),
    created: item.created,
    updated: item.updated,
    version: item.version,
    content_md: item.content_md,
    content_html: item.content_html,
    content_hash: item.content_hash,
    media: item.kind === "withdrawn" ? [] : mediaOf(item.content_md, site.origin),
    // threads always carry it, a withdrawn thread's endcap as []; fragments omit it (§10.3)
    ...(item.authored_kind === "thread" ? { transclusions: item.kind === "withdrawn" ? [] : JSON.parse(item.transclusions ?? "[]") } : {}),
    // a withdrawn stub's endcap omits it, which is what stops it verifying as a stub (§10.6)
    ...(item.stub_of && item.kind !== "withdrawn" ? { stub_of: JSON.parse(item.stub_of) } : {}),
    // omitted when the version involved no generation; an endcap never carries it (§5.7)
    ...(item.generated && item.kind !== "withdrawn" ? { generated: JSON.parse(item.generated) } : {}),
    // omitted when the version has no [[id]] links; an endcap never carries it (§10.3a)
    ...(item.links && item.kind !== "withdrawn" ? { links: JSON.parse(item.links) } : {}),
    changelog: changelog.map((c) => ({
      version: c.version,
      at: c.at,
      note: c.note,
      ...(c.pinned ? { pinned: true } : {}),
      ...(c.note && c.note_generated ? { generated: true } : {}),
    })),
  };
}

// items/{id}/v{n}.json: one pinned version, frozen (§8)
export function pinnedDocument(site: Site, v: Version & Pick<Item, "content_md" | "content_html" | "content_hash" | "transclusions" | "generated" | "stub_of" | "links">) {
  return {
    blyg: "0.4",
    id: v.item_id,
    kind: v.kind,
    version: v.version,
    at: v.at,
    note: v.note,
    pinned: true,
    origin: site.origin,
    author: byline(site),
    content_md: v.content_md,
    content_html: absolutize(v.content_html, site.origin),
    content_hash: v.content_hash,
    ...(v.kind === "thread" ? { transclusions: JSON.parse(v.transclusions ?? "[]") } : {}),
    // a pin carries its own citations (§8)
    ...(v.stub_of ? { stub_of: JSON.parse(v.stub_of) } : {}),
    // a citation includes its provenance (§5.7)
    ...(v.generated ? { generated: JSON.parse(v.generated) } : {}),
    ...(v.links ? { links: JSON.parse(v.links) } : {}),
  };
}

export function archiveIndex(items: Item[], updated: string) {
  return {
    updated,
    items: items.map(({ id, kind, created, updated, version }) => ({ id, kind, created, updated, version })),
  };
}

// one <item> per publish event, newest first; description carries the item's latest HTML (§7)
export function feed(site: Site, events: Version[], latest: Map<string, Item>, updated: string) {
  const entries = events.map((e) => {
    const item = latest.get(e.item_id)!;
    const link = site.origin + pagePath(item);
    const title = e.kind === "withdrawn" ? "withdrawn" : e.note ? `${e.note} — ${excerpt(item.content_md)}` : excerpt(item.content_md);
    return `    <item>
      <guid isPermaLink="false">blyg:${e.item_id}:v${e.version}</guid>
      <link>${esc(link)}</link>
      <title>${esc(title)}</title>
      <description>${cdata(absolutize(item.content_html, site.origin))}</description>
      <pubDate>${rfc822(e.at)}</pubDate>
      <dc:creator>${esc(site.author.name)}</dc:creator>
      <blyg:id>${e.item_id}</blyg:id>
      <blyg:kind>${e.kind}</blyg:kind>
      <blyg:version>${e.version}</blyg:version>
      <blyg:created>${item.created}</blyg:created>
      <blyg:item>${esc(site.origin)}items/${e.item_id}.json</blyg:item>
    </item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:blyg="https://blygger.org/ns/0.1" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${esc(site.title)}</title>
    <link>${esc(site.origin)}</link>
    <description>${esc(site.subtitle)}</description>
    <lastBuildDate>${rfc822(updated)}</lastBuildDate>
    <blyg:level>2</blyg:level>
    <blyg:manifest>${esc(site.origin)}blyg.json</blyg:manifest>
${entries.join("\n")}
  </channel>
</rss>
`;
}

function absolutize(html: string, origin: string) {
  return html.replace(/(src|href)="(?![a-z][a-z0-9+.-]*:|#)([^"]*)"/gi, (_, attr, url) => `${attr}="${esc(new URL(url.replace(/&amp;/g, "&"), origin).href)}"`);
}

function layout(site: Site, title: string, head: string, body: string) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)}</title>
  <link rel="blyg" href="${esc(site.origin)}">
  <link rel="alternate" type="application/rss+xml" title="${esc(site.title)}" href="${esc(site.origin)}feed.xml">${site.menu?.blogroll.length ? `\n  <link rel="blogroll" href="${esc(site.origin)}blogroll.opml">` : ""}
${head}
  <style>
    body { max-width: 38rem; margin: 2rem auto; padding: 0 1rem; font: 17px/1.55 Georgia, serif; color: #222; background: #fdfcf8; }
    a { color: #a0451f; } .meta { font: 13px/1.4 ui-monospace, monospace; color: #777; }
    article { border-bottom: 1px solid #e5e0d5; padding: 1rem 0; }
    blockquote { margin: 0; padding-left: 1rem; border-left: 3px solid #e5e0d5; }
    .blyg-transclusion { margin: 1rem 0; padding: .1rem 1rem; background: #f4f1e8; border-left-color: #a0451f; }
    .blyg-partial { font-style: italic; }
    .masthead { display: flex; gap: .9rem; align-items: center; margin-bottom: 1.5rem; }
    .masthead img { width: 56px; height: 56px; border-radius: 50%; object-fit: cover; flex: none; }
    nav.menu { font: 14px/1.6 ui-monospace, monospace; margin-bottom: 1rem; } nav.menu p { margin: 0; } nav.menu .label { color: #777; }
    ul.archive { list-style: none; padding: 0; } ul.archive li { padding: .45rem 0; border-top: 1px solid #e5e0d5; }
    .masthead p { margin: 0; } .site-name { font-size: 1.35rem; } .site-name a { color: inherit; text-decoration: none; }
    @media (prefers-color-scheme: dark) { body { color: #ddd; background: #161512; } a { color: #e08a5f; } article { border-color: #333; } .blyg-transclusion { background: #1f1d19; border-left-color: #e08a5f; } }
  </style>
</head>
<body>
${masthead(site)}
${menu(site)}${body}
<footer class="meta"><p><a href="https://blygger.org/">made with blygger</a> · <a href="https://blygger.com/">find more blygs</a></p></footer>
</body>
</html>
`;
}

function masthead(site: Site) {
  const a = site.author;
  const avatar = a.avatar ? `<img class="avatar" src="${esc(new URL(a.avatar, site.origin).href)}" alt="" width="56" height="56">\n` : "";
  const links = (a.links ?? []).map((l) => `<a href="${esc(l.url)}" rel="me">${esc(l.label)}</a>`);
  return `<header class="masthead">${avatar}<div>
<p class="site-name"><a href="${esc(site.origin)}">${esc(site.title)}</a></p>
<p><em>${esc(site.subtitle)}</em></p>
<p class="meta">${[...links, `<a href="${esc(site.origin)}feed.xml">rss</a>`, `<a href="${esc(site.origin)}blyg.json">blyg.json</a>`].join(" · ")}</p>
</div></header>`;
}

function menu(site: Site) {
  const m = site.menu;
  if (!m || (!m.pages.length && !m.collections.length && !m.blogroll.length)) return "";
  const row = (label: string, links: string[]) => links.length ? `<p><span class="label">${label}:</span> ${links.join(" · ")}</p>\n` : "";
  return `<nav class="menu" aria-label="menu">
${row("pages", m.pages.map((p) => `<a href="${esc(p.url)}">${esc(p.label)}</a>`))}${row("collections", m.collections.map((c) => `<a href="${esc(c.url)}">${esc(c.name)}</a> <span class="label">${c.count}</span>`))}${row("reading", m.blogroll.map((r) => `<a href="${esc(r.htmlUrl ?? r.xmlUrl)}">${esc(r.title)}</a>`).concat(m.blogroll.length ? [`<a href="${esc(site.origin)}blogroll.opml">opml</a>`] : []))}</nav>
`;
}

const article = (site: Site, i: Item, layer?: string) =>
  `<article>${i.content_html}<p class="meta"><a href="${esc(site.origin + pagePath(i))}">v${i.version} · ${i.updated}</a>${layer ? ` · ${layer}` : ""}</p></article>`;

// h/{slug}/: one collection, newest first; presentation, outside the protocol's paths (§4)
export function collectionPage(site: Site, name: string, items: Item[]) {
  return layout(site, `${name} · ${site.title}`, `  <meta name="description" content="${esc(name)}">`, `<h2>${esc(name)}</h2>\n${items.map((i) => article(site, i)).join("\n") || `<p class="meta">nothing here now</p>`}`);
}

// blogroll.opml (§11): OPML 2.0, no extensions
export function blogrollOpml(site: Site, rolled: Rolled[]) {
  const outline = (r: Rolled) => `    <outline type="rss" text="${esc(r.title)}" title="${esc(r.title)}" xmlUrl="${esc(r.xmlUrl)}"${r.htmlUrl ? ` htmlUrl="${esc(r.htmlUrl)}"` : ""} />`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>${esc(site.title)} blogroll</title></head>
  <body>
${rolled.map(outline).join("\n")}
  </body>
</opml>
`;
}

// the live page cites only versions promised forever: itself and its pins (§8.4)
const pinCitations = (site: Site, item: Item, pins: number[]) =>
  pins.length ? ` · pinned: ${pins.map((n) => `<a href="${esc(site.origin + pagePath(item))}v${n}/">v${n}</a>`).join(", ")}` : "";

// a stub's page names what it responds to; presentation from stub_of.cited, never part of content_html (§5.9)
function respondsTo(item: Item) {
  if (!item.stub_of) return "";
  const stub = JSON.parse(item.stub_of) as StubOf;
  const url = stub.cited?.url ?? `${stub.origin}items/${stub.id}.json`;
  const label = stub.cited?.source ?? new URL(stub.origin).host;
  return `<p class="meta">in response to <a href="${esc(url)}">${esc(label)}</a> · v${stub.version}</p>\n`;
}

export function itemPage(site: Site, item: Item, pins: number[] = []) {
  const url = site.origin + pagePath(item);
  const desc = esc(excerpt(item.content_md, 200));
  const head = `  <link rel="alternate" type="application/json" href="${esc(site.origin)}items/${item.id}.json">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="${esc(site.title)}">
  <meta property="og:title" content="${desc}">
  <meta property="og:url" content="${esc(url)}">
  <meta name="description" content="${desc}">`;
  const body = item.kind === "withdrawn"
    ? `<p class="meta">withdrawn · v${item.version}${pinCitations(site, item, pins)}</p>`
    : `<article>${respondsTo(item)}${item.content_html}<p class="meta">${item.kind} · v${item.version} · ${item.updated}${pinCitations(site, item, pins)}</p></article>`;
  return layout(site, excerpt(item.content_md, 60) || site.title, head, body);
}

// {page}v{n}/: the human twin of a pin, visibly frozen, canonical to the live page (§8.4)
export function pinnedPage(site: Site, item: Item, v: Version & Pick<Item, "content_md" | "content_html">) {
  const live = site.origin + pagePath(item);
  const head = `  <link rel="canonical" href="${esc(live)}">
  <link rel="alternate" type="application/json" href="${esc(site.origin)}items/${item.id}/v${v.version}.json">
  <meta name="description" content="${esc(excerpt(v.content_md, 200))}">`;
  const body = `<p class="meta">frozen: v${v.version} as pinned, published ${v.at} · <a href="${esc(live)}">live version</a> · <a href="${esc(site.origin)}items/${item.id}/v${v.version}.json">json</a></p>
<article>${absolutize(v.content_html, site.origin)}<p class="meta">${v.kind} · v${v.version}${v.note ? ` · ${esc(v.note)}` : ""}</p></article>`;
  return layout(site, `${excerpt(v.content_md, 60) || site.title} (v${v.version})`, head, body);
}

// the home page, pace-layered (src/pace.ts): each post's layer shows beside its version
export function indexPage(site: Site, items: (Item & { layer?: string })[]) {
  const list = items
    .filter((i) => i.kind !== "withdrawn")
    .map((i) => article(site, i, i.layer))
    .join("\n");
  const image = site.author.avatar ? `\n  <meta property="og:image" content="${esc(new URL(site.author.avatar, site.origin).href)}">` : "";
  return layout(site, site.title, `  <meta name="description" content="${esc(site.subtitle)}">${image}`, `${list}\n<p class="meta"><a href="${esc(site.origin)}archive/">everything, newest first</a></p>`);
}

// archive/: the synchronic view, every post newest first, one line each
export function archivePage(site: Site, items: Item[]) {
  const list = items
    .filter((i) => i.kind !== "withdrawn")
    .map((i) => `<li><a href="${esc(site.origin + pagePath(i))}">${esc(excerpt(i.content_md, 80) || i.id)}</a> <span class="meta">${i.authored_kind} · v${i.version} · ${i.updated.slice(0, 10)}</span></li>`)
    .join("\n");
  return layout(site, `archive · ${site.title}`, `  <meta name="description" content="everything on ${esc(site.title)}, newest first">`, `<h2>archive</h2>\n<ul class="archive">\n${list}\n</ul>`);
}
