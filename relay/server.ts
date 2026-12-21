// Magic relay: en lille "postkasse" mellem mine magi-apps (Noter+, Lommeregner, Stopur …).
// Hvert rum (en kort kode) har ét lille JSON-objekt. Apps skriver felter med POST og
// lytter med Server-Sent Events. Alt ligger i hukommelsen; apps sender selv deres
// seneste tilstand igen, hvis serveren er startet forfra.
//
//   GET  /r/:rum          -> { rev, state }
//   POST /r/:rum          body { felt: værdi, ... }  (værdi null sletter feltet)
//   GET  /r/:rum/events   -> text/event-stream, sender { rev, state } ved hver ændring
//   DELETE /r/:rum        -> fjerner rummet helt (lyttere får en tom state)
//   GET  /status          -> alle rum: hvem lytter/henter, felter, seneste beskeder (til dashboardet)
//   GET  /status/:rum     -> ét rum: state, lyttere, hvem der er set, log (opretter ikke rummet)
//
// Musik (alle apps kan bruge den, fx Slomo):
//   GET  /music/search?q=…&limit=5&country=dk -> { ok, q, tracks: [{ id, title, artist, album, art, preview, ms, url }] }
//   GET  /music/audio?id=<id> (eller ?q=…)    -> 30-sek. smagsprøve (audio/mp4) med CORS, så en webapp kan bearbejde lyden
//   Feltet "music" i et rum: { q, at, src, id, title, artist, album, art, preview, ok, alts: [{ id, title, artist, art }] }
//     - POST music { q, at } uden id: relæet slår sangen op og skriver resultatet (samme at).
//     - POST google { q, at, via:"keys" } (SecretKeys): relæet laver også "music" ud fra teksten.
//
// Afsenderen genkendes på User-Agent ("Keyboard/1 CFNetwork …" = Keyboard) eller ?c=navn.
//
// Et felt, der er et objekt med "at" (ms), overskrives kun af en nyere værdi.

type LogEntry = { at: number; who: string; rev: number; fields: Record<string, string> };
type Room = {
  state: Record<string, unknown>; rev: number; touched: number; subs: Set<(s: string) => void>;
  listeners: Map<(s: string) => void, { who: string; since: number }>;
  seen: Record<string, { at: number; via: string }>;
  log: LogEntry[];
};

const rooms = new Map<string, Room>();
const STARTED = Date.now();
const LOG_MAX = 80;
const MAX_BODY = 16_000;
const MAX_KEYS = 32;
const TTL = 7 * 24 * 3600_000;

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

function getRoom(id: string): Room {
  let r = rooms.get(id);
  if (!r) {
    r = { state: {}, rev: 0, touched: Date.now(), subs: new Set(), listeners: new Map(), seen: {}, log: [] };
    rooms.set(id, r);
  }
  r.touched = Date.now();
  return r;
}

function sweep() {
  const now = Date.now();
  for (const [id, r] of rooms) if (!r.subs.size && now - r.touched > TTL) rooms.delete(id);
}

// Hvem sender: ?c=navn, ellers første ord i User-Agent (iOS-apps: "Keyboard/1 CFNetwork/…")
function whoOf(req: Request, url: URL): string {
  const c = url.searchParams.get('c');
  if (c) return c.replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 24) || 'ukendt';
  const ua = req.headers.get('user-agent') || '';
  if (!ua) return 'ukendt';
  if (/^Mozilla/.test(ua)) return /iPhone|iPad/.test(ua) ? 'browser-ios' : 'browser';
  let first = ua.split('/')[0].trim();
  try { first = decodeURIComponent(first); } catch { /* behold */ }
  return first.replace(/[^\p{L}\p{N} _-]/gu, '').slice(0, 24) || 'ukendt';
}

function markSeen(r: Room, who: string, via: string) {
  r.seen[who] = { at: Date.now(), via };
}

function preview(v: unknown): string {
  if (v === null) return '∅';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 140 ? s.slice(0, 139) + '…' : s;
}

const atOf = (v: unknown) => (v && typeof v === 'object' && typeof (v as { at?: unknown }).at === 'number' ? (v as { at: number }).at : null);

function apply(r: Room, patch: Record<string, unknown>, who = 'ukendt') {
  let changed = false;
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(k)) continue;
    if (v === null) {
      if (k in r.state) { delete r.state[k]; changed = true; fields[k] = '∅'; }
      continue;
    }
    const oldAt = atOf(r.state[k]);
    const newAt = atOf(v);
    if (oldAt !== null && newAt !== null && newAt < oldAt) continue; // ældre end det vi har
    if (!(k in r.state) && Object.keys(r.state).length >= MAX_KEYS) continue;
    r.state[k] = v;
    changed = true;
    fields[k] = preview(v);
  }
  if (changed) {
    r.rev++;
    r.log.push({ at: Date.now(), who, rev: r.rev, fields });
    if (r.log.length > LOG_MAX) r.log.splice(0, r.log.length - LOG_MAX);
    const msg = `data: ${JSON.stringify({ rev: r.rev, state: r.state })}\n\n`;
    for (const send of r.subs) send(msg);
  }
}

function events(req: Request, r: Room, who: string) {
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    start(c) {
      const send = (s: string) => { try { c.enqueue(enc.encode(s)); } catch { cleanup(); } };
      send(`retry: 2000\n\ndata: ${JSON.stringify({ rev: r.rev, state: r.state })}\n\n`);
      r.subs.add(send);
      r.listeners.set(send, { who, since: Date.now() });
      markSeen(r, who, 'lytter');
      const ping = setInterval(() => send(': ping\n\n'), 15_000);
      cleanup = () => {
        clearInterval(ping);
        if (r.subs.delete(send)) markSeen(r, who, 'lukket');
        r.listeners.delete(send);
        r.touched = Date.now();
      };
      req.signal.addEventListener('abort', () => cleanup());
    },
    cancel() { cleanup(); },
  });
  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' },
  });
}

function listenersOf(r: Room) {
  return [...r.listeners.values()];
}

function summary(id: string, r: Room, full: boolean) {
  const fields: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(r.state)) fields[k] = atOf(v);
  const base = { id, rev: r.rev, touched: r.touched, listeners: listenersOf(r), seen: r.seen, fields };
  return full ? { ...base, state: r.state, log: r.log } : { ...base, log: r.log.slice(-5) };
}

// ---------- Musik ----------

type Track = { id: number; title: string; artist: string; album: string; art: string; preview: string; ms: number; url: string };
const searchCache = new Map<string, { at: number; tracks: Track[] }>();
const trackById = new Map<number, Track>();
const audioCache = new Map<number, { at: number; buf: ArrayBuffer; type: string }>();
const AUDIO_MAX = 40;
const SEARCH_TTL = 6 * 3600_000;

const normQ = (q: string) => q.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);

function trim<K, V>(m: Map<K, V>, max: number) {
  while (m.size > max) m.delete(m.keys().next().value as K);
}

function toTrack(x: Record<string, unknown>): Track | null {
  if (typeof x.previewUrl !== 'string' || typeof x.trackId !== 'number') return null;
  const art = typeof x.artworkUrl100 === 'string' ? x.artworkUrl100.replace(/\/\d+x\d+bb\./, '/600x600bb.') : '';
  return {
    id: x.trackId, title: String(x.trackName ?? ''), artist: String(x.artistName ?? ''), album: String(x.collectionName ?? ''),
    art, preview: x.previewUrl, ms: Number(x.trackTimeMillis ?? 0), url: String(x.trackViewUrl ?? ''),
  };
}

async function itunes(path: string): Promise<Track[]> {
  const res = await fetch('https://itunes.apple.com/' + path, { headers: { 'User-Agent': 'magic-relay/1' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('itunes ' + res.status);
  const data = (await res.json()) as { results?: Record<string, unknown>[] };
  const out: Track[] = [];
  for (const x of data.results ?? []) { const t = toTrack(x); if (t) { out.push(t); trackById.set(t.id, t); } }
  trim(trackById, 2000);
  return out;
}

// Tilskueren skriver ofte kun begyndelsen ("blind") og trykker så på Spotifys forslag.
// Derfor hentes 25 hits, og sange hvor hvert ord matcher begyndelsen af et ord i titel/kunstner kommer først
// (titel først, så kunstner), ellers iTunes' egen rækkefølge (popularitet).
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N} ]/gu, ' ');
function rankTracks(q: string, tracks: Track[]): Track[] {
  const toks = fold(q).split(/\s+/).filter(Boolean);
  if (!toks.length) return tracks;
  const score = (t: Track, i: number) => {
    const tw = fold(t.title).split(/\s+/).filter(Boolean), aw = fold(t.artist).split(/\s+/).filter(Boolean);
    const all = tw.concat(aw);
    let s = 0;
    if (toks.every((k) => all.some((w) => w.startsWith(k)))) s += 100;
    if (toks.every((k) => tw.some((w) => w.startsWith(k)))) s += 30;
    if (fold(t.title).trim().startsWith(toks.join(' '))) s += 40;
    if (/karaoke|instrumental|tribute|cover|remix|sped up|slowed/i.test(t.title + ' ' + t.album)) s -= 25;
    return s - i * 0.8; // iTunes' rækkefølge som tiebreak
  };
  const seen = new Set<string>();
  return tracks.map((t, i) => ({ t, s: score(t, i) })).sort((a, b) => b.s - a.s).map((x) => x.t)
    .filter((t) => { const k = fold(t.title + '|' + t.artist); if (seen.has(k)) return false; seen.add(k); return true; });
}

async function searchMusic(qRaw: string, limit = 5, country = 'dk'): Promise<Track[]> {
  const q = normQ(qRaw);
  if (!q) return [];
  const key = `${country}|${limit}|${q.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.tracks;
  const path = (c: string, term: string) => `search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=25&country=${c}`;
  let raw = await itunes(path(country, q));
  if (!raw.length && country !== 'us') raw = await itunes(path('us', q));
  // Halvt sidste ord ("blinding lig"): prøv også uden det, og lad rangeringen vælge
  const words = q.split(' ');
  if (words.length > 1 && !rankTracks(q, raw).some((t) => score1(q, t))) {
    try { raw = raw.concat(await itunes(path(country, words.slice(0, -1).join(' ')))); } catch { /* behold */ }
  }
  const tracks = rankTracks(q, raw).slice(0, limit);
  searchCache.set(key, { at: Date.now(), tracks });
  trim(searchCache, 500);
  return tracks;
}
function score1(q: string, t: Track) {
  const toks = fold(q).split(/\s+/).filter(Boolean);
  const all = fold(t.title + ' ' + t.artist).split(/\s+/);
  return toks.every((k) => all.some((w) => w.startsWith(k)));
}

async function trackFor(id: number | null, q: string | null): Promise<Track | null> {
  if (id) {
    const t = trackById.get(id);
    if (t) return t;
    const r = await itunes(`lookup?id=${id}&country=dk`);
    if (r[0]) return r[0];
    return (await itunes(`lookup?id=${id}&country=us`))[0] ?? null;
  }
  if (q) return (await searchMusic(q, 5))[0] ?? null;
  return null;
}

async function audioResponse(url: URL): Promise<Response> {
  const id = Number(url.searchParams.get('id')) || null;
  const q = url.searchParams.get('q');
  let t: Track | null = null;
  try { t = await trackFor(id, q); } catch { return json({ error: 'search failed' }, 502); }
  if (!t) return json({ error: 'no track' }, 404);
  let a = audioCache.get(t.id);
  if (!a) {
    const host = new URL(t.preview).hostname;
    if (!/(\.apple\.com|\.mzstatic\.com)$/.test(host)) return json({ error: 'bad host' }, 400);
    try {
      const res = await fetch(t.preview, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) return json({ error: 'audio ' + res.status }, 502);
      a = { at: Date.now(), buf: await res.arrayBuffer(), type: res.headers.get('content-type') || 'audio/mp4' };
    } catch { return json({ error: 'audio failed' }, 502); }
    audioCache.set(t.id, a);
    trim(audioCache, AUDIO_MAX);
  }
  return new Response(a.buf, {
    headers: { ...CORS, 'Content-Type': a.type, 'Cache-Control': 'public, max-age=86400', 'X-Track-Id': String(t.id) },
  });
}

// Slår sangen op og skriver "music" i rummet, medmindre en nyere forespørgsel er kommet imens.
async function resolveMusic(r: Room, q: string, at: number, src: string) {
  const qq = normQ(q);
  if (!qq) return;
  let list: Track[] = [];
  try { list = await searchMusic(qq, 5); } catch { list = []; }
  const t = list[0] ?? null;
  const cur = r.state.music as { at?: number } | undefined;
  if (cur && typeof cur.at === 'number' && cur.at > at) return;
  // alts = de 5 bedste bud, så magikeren kan skifte med ét tryk (dashboard / Slomo), hvis tilskueren valgte et forslag i Spotify
  const alts = list.map((x) => ({ id: x.id, title: x.title, artist: x.artist, art: x.art.replace('600x600', '100x100') }));
  const music = t
    ? { q: qq, at, src, ok: true, id: t.id, title: t.title, artist: t.artist, album: t.album, art: t.art, preview: t.preview, ms: t.ms, alts }
    : { q: qq, at, src, ok: false, alts };
  apply(r, { music }, 'musik');
}

function musicTriggers(r: Room, patch: Record<string, unknown>) {
  const m = patch.music as { q?: unknown; at?: unknown; id?: unknown; src?: unknown; ok?: unknown } | null | undefined;
  if (m && typeof m === 'object' && typeof m.q === 'string' && m.id == null && m.ok == null) {
    const at = typeof m.at === 'number' ? m.at : Date.now();
    void resolveMusic(r, m.q, at, typeof m.src === 'string' ? m.src.slice(0, 16) : 'app');
    return;
  }
  const g = patch.google as { q?: unknown; at?: unknown; via?: unknown } | null | undefined;
  if (g && typeof g === 'object' && g.via === 'keys' && typeof g.q === 'string' && normQ(g.q).length >= 2) {
    const at = typeof g.at === 'number' ? g.at : Date.now();
    const cur = r.state.music as { q?: string; at?: number; ok?: boolean } | undefined;
    if (cur && typeof cur.at === 'number' && cur.at > at) return;
    if (cur && cur.q === normQ(g.q) && cur.ok) return;
    void resolveMusic(r, g.q, at, 'keys');
  }
}

export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true, rooms: rooms.size, started: STARTED, now: Date.now() });
  if (url.pathname === '/status' || url.pathname === '/status/') {
    const list = [...rooms.entries()].map(([id, r]) => summary(id, r, false)).sort((a, b) => b.touched - a.touched);
    return json({ ok: true, now: Date.now(), started: STARTED, rooms: list });
  }
  const sm = url.pathname.match(/^\/status\/([a-zA-Z0-9-]{3,40})\/?$/);
  if (sm) {
    const id = sm[1].toLowerCase();
    const r = rooms.get(id);
    return json({ ok: true, now: Date.now(), started: STARTED, room: r ? summary(id, r, true) : null });
  }
  if (url.pathname === '/music/search') {
    const q = url.searchParams.get('q') || '';
    const limit = Math.min(25, Math.max(1, Number(url.searchParams.get('limit')) || 5));
    const country = (url.searchParams.get('country') || 'dk').replace(/[^a-z]/gi, '').slice(0, 2).toLowerCase() || 'dk';
    try { return json({ ok: true, q: normQ(q), tracks: await searchMusic(q, limit, country) }); }
    catch { return json({ ok: false, q: normQ(q), tracks: [] }, 502); }
  }
  if (url.pathname === '/music/audio') return audioResponse(url);
  const m = url.pathname.match(/^\/r\/([a-zA-Z0-9-]{3,40})(\/events)?\/?$/);
  if (!m) return json({ error: 'not found' }, 404);
  const id = m[1].toLowerCase();
  const who = whoOf(req, url);
  if (req.method === 'DELETE' && !m[2]) {
    const old = rooms.get(id);
    if (old) {
      if (old.subs.size) {
        // Lyttere beholder forbindelsen: tøm rummet i stedet for at fjerne det
        old.state = {};
        old.rev++;
        old.log = [{ at: Date.now(), who, rev: old.rev, fields: { '*': 'ryddet' } }];
        const msg = `data: ${JSON.stringify({ rev: old.rev, state: {} })}\n\n`;
        for (const send of old.subs) send(msg);
      } else rooms.delete(id);
    }
    return json({ ok: true, deleted: !!old });
  }
  const r = getRoom(id);
  if (m[2]) return events(req, r, who);
  if (req.method === 'GET') { markSeen(r, who, 'henter'); return json({ rev: r.rev, state: r.state }); }
  if (req.method === 'POST') {
    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: 'too big' }, 413);
    let patch: unknown;
    try { patch = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return json({ error: 'expected object' }, 400);
    markSeen(r, who, 'skriver');
    apply(r, patch as Record<string, unknown>, who);
    musicTriggers(r, patch as Record<string, unknown>);
    if (Math.random() < 0.05) sweep();
    return json({ rev: r.rev, state: r.state });
  }
  return json({ error: 'method' }, 405);
}

Bun.serve({ port: Number(Bun.env.PORT || 3000), idleTimeout: 255, fetch: handle });
console.log('magic relay klar på port', Bun.env.PORT || 3000);
