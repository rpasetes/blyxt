// Images posted to Pub (§5.4): kept in D1 by the SHA-256 of their bytes and served at media/{sha256}.{ext}, so a
// media URL can only ever serve the bytes it names. Nothing is deleted; a published version shows its images forever.
import { MEDIA_PATH, now } from "./blyg";

// D1 caps a row at 2,000,000 bytes; Telegram's largest compressed photo is usually well under it
export const MAX_MEDIA = 1_900_000;
const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png" };

export type PhotoSize = { file_id: string; file_unique_id: string; width: number; height: number; file_size?: number };

// the largest size that fits, stored once; a photo already stored (an edited caption, a retry) isn't fetched again
export async function storePhoto(db: D1Database, token: string, sizes: PhotoSize[]): Promise<{ path: string } | { error: string }> {
  const fits = sizes.filter((s) => (s.file_size ?? 0) <= MAX_MEDIA).sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!fits) return { error: "the photo is too large to store" };
  const known = await db.prepare("SELECT sha256 FROM media WHERE tg_unique_id = ?").bind(fits.file_unique_id).first<{ sha256: string }>();
  if (known) return { path: `media/${known.sha256}.jpg` };
  const file = (await (await fetch(`https://api.telegram.org/bot${token}/getFile`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: fits.file_id }),
  })).json()) as { ok: boolean; result?: { file_path?: string } };
  if (!file.ok || !file.result?.file_path) return { error: "Telegram didn't hand over the photo" };
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.result.file_path}`);
  if (!res.ok) return { error: "Telegram didn't hand over the photo" };
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_MEDIA) return { error: "the photo is too large to store" };
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  // Telegram's photos are always JPEG
  await db.prepare("INSERT OR IGNORE INTO media (sha256, mime, bytes, tg_unique_id, created) VALUES (?, 'image/jpeg', ?, ?, ?)")
    .bind(sha256, bytes, fits.file_unique_id, now()).run();
  return { path: `media/${sha256}.jpg` };
}

// immutable by construction, so cached for a year
export async function serveMedia(req: Request, db: D1Database, path: string) {
  const m = path.match(MEDIA_PATH);
  if (!m) return null;
  const row = await db.prepare("SELECT mime, bytes FROM media WHERE sha256 = ?").bind(m[1]).first<{ mime: string; bytes: ArrayBuffer | number[] }>();
  if (!row || row.mime !== MIME[m[2]]) return null;
  const headers = { "content-type": row.mime, "access-control-allow-origin": "*", "cache-control": "public, max-age=31536000, immutable", etag: `"${m[1]}"` };
  if (req.headers.get("if-none-match") === headers.etag) return new Response(null, { status: 304, headers });
  // D1 hands a BLOB back as an array of numbers
  return new Response(new Uint8Array(row.bytes as ArrayBuffer), { headers });
}
