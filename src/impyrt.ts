// [TK]impyrt=…[/TK]: AI text pasted in from another tool, disclosed as generated (§5.7 rule 7). The grammar is
// Blygger Studio's (src/tk.ts, decision #37), so a post reads the same in either client, and none of it reaches the
// wire: content_md keeps the pasted words bare, content_html wraps each span in blyg-tk-gen, and generated[] has
// one entry per span, with no sources and the model only when you named one (`[TK]impyrt <model>=…[/TK]`).
// blyxt runs no model, so a [TK] scope that isn't impyrt is refused rather than published as if it were generated.
import type { Generated } from "./blyg";

export type Span = { start: number; end: number; block: boolean; model?: string };

// the first `=` ends the keyword, so the pasted text may hold `=` freely; `[TK]impyrt[=]…[/TK]` means the same
const INLINE = /^\s*impyrt(?:[ \t]+([^\s=]+))?[ \t]*=/i;
const KEYWORD = /^impyrt(?:[ \t]+(\S+))?$/i;
// a scope alone in its paragraph is block output; a document edge counts as a blank line
const BLANK_BEFORE = /(^\s*|\n[ \t]*\n)[ \t]*$/;
const BLANK_AFTER = /^[ \t]*(\n[ \t]*\n|\s*$)/;

// fenced blocks and code spans: a [TK] written there is an example of the grammar, not a scope
function codeRanges(src: string) {
  return [...src.matchAll(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?=\n|$)|$)|`[^`\n]+`/gm)].map((m) => [m.index!, m.index! + m[0].length]);
}

// the markdown with every scope stripped to its pasted words, and where those words now sit
export function impyrt(src: string): { md: string; spans: Span[] } | { error: string } {
  if (!src.includes("[TK]")) return { md: src, spans: [] };
  const code = codeRanges(src);
  const find = (token: string, from: number) => {
    let at = src.indexOf(token, from);
    while (at !== -1 && code.some(([a, b]) => at >= a && at < b)) at = src.indexOf(token, at + token.length);
    return at;
  };
  let md = "";
  let last = 0;
  const spans: Span[] = [];
  for (let open = find("[TK]", 0); open !== -1; open = find("[TK]", last)) {
    const close = find("[/TK]", open + 4);
    if (close === -1) return { error: "a [TK] has no [/TK] to close it" };
    if (find("[TK]", open + 4) !== -1 && find("[TK]", open + 4) < close) return { error: "[TK] scopes can't nest" };
    const inner = src.slice(open + 4, close);
    const eq = find("[=]", open + 4);
    let text: string;
    let model: string | undefined;
    const inline = INLINE.exec(inner);
    const keyword = eq !== -1 && eq < close ? KEYWORD.exec(src.slice(open + 4, eq).trim()) : null;
    if (keyword) [text, model] = [src.slice(eq + 3, close), keyword[1]];
    else if (inline) [text, model] = [inner.slice(inline[0].length), inline[1]];
    else return { error: "blyxt runs no model, so the only [TK] it publishes is [TK]impyrt=<pasted text>[/TK]" };
    if (!text.trim()) return { error: "a [TK]impyrt scope has no pasted text" };
    const block = BLANK_BEFORE.test(src.slice(0, open)) && BLANK_AFTER.test(src.slice(close + 5));
    if (!block && /\n[ \t]*\n/.test(text.trim())) return { error: "pasted paragraphs need [TK] and [/TK] on their own, with a blank line before and after" };
    md += src.slice(last, open);
    spans.push({ start: md.length, end: md.length + text.length, block, ...(model ? { model } : {}) });
    md += text;
    last = close + 5;
  }
  return { md: md + src.slice(last), spans };
}

export const disclosed = (spans: Span[]): Generated[] => spans.map((s) => ({ sources: [], ...(s.model ? { model: s.model } : {}) }));

// Private Use Area sentinels: never written by an author or produced by marked, so they survive rendering intact
const BLOCK = String.fromCharCode(0xe000);
const OPEN = String.fromCharCode(0xe001);
const CLOSE = String.fromCharCode(0xe002);

// the stripped markdown, rendered with each span marked: a block rendered on its own inside a <div>, so a pasted
// passage of several paragraphs stays one wrapper; an inline span as a <span> in the flowing text around it
export function renderMarked(md: string, spans: Span[], render: (src: string) => string): { html: string } | { error: string } {
  if (!spans.length) return { html: render(md) };
  let annotated = "";
  let last = 0;
  const blocks = new Map<string, string>();
  spans.forEach((s, i) => {
    annotated += md.slice(last, s.start);
    const text = md.slice(s.start, s.end);
    if (s.block) {
      const token = `${BLOCK}${i}${BLOCK}`;
      blocks.set(token, `<div class="blyg-tk-gen">\n${render(text.trim())}</div>`);
      annotated += token;
    } else annotated += OPEN + text + CLOSE;
    last = s.end;
  });
  let html = render(annotated + md.slice(last));
  for (const [token, div] of blocks) {
    if (!html.includes(`<p>${token}</p>`)) return { error: "a pasted block has to stand as its own paragraph" };
    html = html.replace(`<p>${token}</p>`, () => div);
  }
  // an inline span must open and close at the same depth, outside any tag: never half inside *emphasis* or a link
  const parts = html.split(/(<[^>]*>)/);
  let depth: string[] | null = null;
  for (const part of parts) {
    if (part.startsWith("<")) {
      if (part.includes(OPEN) || part.includes(CLOSE)) return { error: "pasted text can't sit inside a link or an image" };
      if (!depth || /^<(br|img|hr|input)\b|\/>$/i.test(part)) continue;
      const tag = part.match(/^<\/?([a-z0-9]+)/i)?.[1]?.toLowerCase();
      if (!tag) continue;
      if (part.startsWith("</")) { if (depth.pop() !== tag) return { error: "pasted text has to start and end outside *emphasis* and links" }; }
      else depth.push(tag);
      continue;
    }
    for (const ch of part) {
      if (ch === OPEN) depth = [];
      if (ch === CLOSE) { if (depth?.length) return { error: "pasted text has to start and end outside *emphasis* and links" }; depth = null; }
    }
  }
  return { html: html.split(OPEN).join('<span class="blyg-tk-gen">').split(CLOSE).join("</span>") };
}
