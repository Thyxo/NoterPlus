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

type Id = number | string; // iTunes = tal, Deezer = "d123"
type Track = { id: Id; pop?: number; title: string; artist: string; album: string; art: string; preview: string; ms: number; url: string };
const searchCache = new Map<string, { at: number; tracks: Track[] }>();
const trackById = new Map<Id, Track>();
const audioCache = new Map<Id, { at: number; buf: ArrayBuffer; type: string }>();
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

// Deezer bruges, fordi den kender popularitet (rank 0…1.000.000) og finder sange ud fra halve ord.
function dzTrack(x: Record<string, any>): Track | null {
  if (typeof x?.id !== 'number' || !x.preview || !x.title) return null;
  return {
    id: 'd' + x.id, pop: Math.min(1, Number(x.rank ?? 0) / 1e6), title: String(x.title), artist: String(x.artist?.name ?? ''),
    album: String(x.album?.title ?? ''), art: String(x.album?.cover_big ?? ''), preview: String(x.preview),
    ms: Number(x.duration ?? 0) * 1000, url: String(x.link ?? ''),
  };
}
async function deezer(path: string): Promise<Record<string, any>> {
  const res = await fetch('https://api.deezer.com/' + path, { headers: { 'User-Agent': 'magic-relay/1' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error('deezer ' + res.status);
  return (await res.json()) as Record<string, any>;
}
async function deezerSearch(q: string): Promise<Track[]> {
  const d = await deezer(`search?q=${encodeURIComponent(q)}&limit=30`);
  const out: Track[] = [];
  for (const x of d.data ?? []) { const t = dzTrack(x); if (t) { out.push(t); trackById.set(t.id, t); } }
  return out;
}

// Tilskueren skriver ofte kun begyndelsen ("blind") og trykker så på Spotifys forslag. Derfor vinder den mest
// populære sang, hvor alle ord er begyndelsen af et ord i titel eller kunstner. Findes der ingen, tages det bedste hit.
const fold = (s: string) => s.toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').normalize('NFD').replace(/[\u0300-\u036f'’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (s: string) => fold(s).split(' ').filter(Boolean);
const core = (title: string) => fold(title.replace(/[([].*$/, '').replace(/\s-\s.*$/, '')) || fold(title);
// Remix, live, akustisk … står i parentes eller efter en bindestreg og er en anden lyd end originalen
const variant = (title: string) => (/remix|acoustic|akustisk|\blive\b|version|mix\b|\bedit\b|demo|toppen af poppen/i.exec(title.slice(title.search(/[([]|\s-\s/) >= 0 ? title.search(/[([]|\s-\s/) : title.length)) || [''])[0].toLowerCase();
const songKey = (t: Track) => core(t.title) + '|' + words(t.artist).slice(0, 2).join(' ') + '|' + variant(t.title);
const FAKE = /karaoke|instrumental|tribute|made famous|originally performed|in the style of|cover|remix|sped up|slowed|nightcore|8d|lullaby|ringtone/i;

function matches(q: string, t: Track): boolean {
  const all = words(t.title + ' ' + t.artist);
  return words(q).every((k) => all.some((w) => w.startsWith(k)));
}

function rankTracks(q: string, lists: Track[][]): Track[] {
  const best = new Map<string, { t: Track; s: number; pop: number }>();
  const qf = fold(q);
  for (const list of lists) list.forEach((t, i) => {
    const pop = t.pop ?? Math.max(0.1, 0.5 - i * 0.03); // iTunes har ingen popularitet: brug rækkefølgen
    let s = pop * 100;
    if (matches(q, t)) s += 200;
    if (qf.length >= 4 && (core(t.title) === qf || fold(t.title + ' ' + t.artist).startsWith(qf + ' ') && qf.includes(' '))) s += 15;
    if (FAKE.test(t.title + ' ' + t.album + ' ' + t.artist) && !FAKE.test(q)) s -= 80;
    else if (variant(t.title)) s -= 25;
    const k = songKey(t), old = best.get(k);
    if (!old) best.set(k, { t, s, pop });
    else {
      // Samme sang begge steder: højeste score, men helst iTunes' lydfil (Deezers links udløber)
      const t2 = typeof old.t.id === 'number' ? old.t : typeof t.id === 'number' ? t : s > old.s ? t : old.t;
      best.set(k, { t: t2, s: Math.max(s, old.s), pop });
    }
  });
  return [...best.values()].sort((a, b) => b.s - a.s).map((x) => x.t);
}

async function searchMusic(qRaw: string, limit = 5, country = 'dk'): Promise<Track[]> {
  const q = normQ(qRaw);
  if (!q) return [];
  const key = `${country}|${q.toLowerCase()}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit.tracks.slice(0, limit);
  let failed = 0;
  const get = async (term: string) => Promise.all([
    deezerSearch(term).catch(() => { failed++; return [] as Track[]; }),
    itunes(`search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=25&country=${country}`).catch(() => { failed++; return [] as Track[]; }),
  ]);
  const lists: Track[][] = await get(q);
  // Intet, der passer (slåfejl eller halvt ord): fjern et ord ad gangen bagfra, så der altid kommer en sang
  const ws = q.split(' ');
  for (let n = ws.length - 1; n >= 1 && n >= ws.length - 3 && !lists.flat().some((t) => matches(q, t)); n--) {
    lists.push(...(await get(ws.slice(0, n).join(' '))));
  }
  const tracks = rankTracks(q, lists).slice(0, 25);
  if (!tracks.length && failed) throw new Error('search failed');
  if (!failed) { searchCache.set(key, { at: Date.now(), tracks }); trim(searchCache, 500); }
  return tracks.slice(0, limit);
}

async function trackFor(id: Id | null, q: string | null, fresh = false): Promise<Track | null> {
  if (id) {
    const t = trackById.get(id);
    if (t && !fresh) return t;
    if (typeof id === 'string') {
      const d = dzTrack(await deezer('track/' + id.slice(1)));
      if (d) trackById.set(d.id, d);
      return d;
    }
    const r = await itunes(`lookup?id=${id}&country=dk`);
    if (r[0]) return r[0];
    return (await itunes(`lookup?id=${id}&country=us`))[0] ?? null;
  }
  if (q) return (await searchMusic(q, 5))[0] ?? null;
  return null;
}

async function loadAudio(t: Track) {
  const host = new URL(t.preview).hostname;
  if (!/(\.apple\.com|\.mzstatic\.com|\.dzcdn\.net)$/.test(host)) throw new Error('bad host');
  const res = await fetch(t.preview, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('audio ' + res.status);
  return { at: Date.now(), buf: await res.arrayBuffer(), type: res.headers.get('content-type') || 'audio/mp4' };
}

async function audioResponse(url: URL): Promise<Response> {
  const rawId = url.searchParams.get('id') || '';
  const id: Id | null = /^d\d+$/.test(rawId) ? rawId : Number(rawId) || null;
  const q = url.searchParams.get('q');
  let t: Track | null = null;
  try { t = await trackFor(id, q); } catch { return json({ error: 'search failed' }, 502); }
  if (!t) return json({ error: 'no track' }, 404);
  let a = audioCache.get(t.id);
  if (!a) {
    try { a = await loadAudio(t); }
    catch {
      // Udløbet link: slå sangen op igen og prøv én gang til
      try { t = (await trackFor(t.id, null, true)) ?? t; a = await loadAudio(t); }
      catch { return json({ error: 'audio failed' }, 502); }
    }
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
  const alts = list.map((x) => ({ id: x.id, title: x.title, artist: x.artist, art: x.art.replace('600x600', '100x100').replace('500x500', '120x120') }));
  const music = t
    ? { q: qq, at, src, ok: true, id: t.id, title: t.title, artist: t.artist, album: t.album, art: t.art, preview: t.preview, ms: t.ms, alts }
    : { q: qq, at, src, ok: false, alts };
  apply(r, { music }, 'musik');
  if (t) void warmAudio(t);
}

// Hent lyden med det samme, så siden får den uden ventetid
async function warmAudio(t: Track) {
  if (audioCache.has(t.id)) return;
  try { audioCache.set(t.id, await loadAudio(t)); trim(audioCache, AUDIO_MAX); } catch { /* siden prøver selv igen */ }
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
    // retur + luk giver samme tekst to gange: behold (også et bud, magikeren selv har valgt)
    if (cur && cur.q === normQ(g.q) && cur.ok && at - (cur.at ?? 0) < 10 * 60_000) return;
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

// Selvtest i loggen ved start: viser, at sangsøgning og lyd virker herfra
void (async () => {
  for (const q of ['blind', 'shape of y', 'shape of you ed sheeran', 'bohem', 'dancing q', 'ed sheeran', 'viva la', 'hjem fra', 'mr brightsde']) {
    try { console.log('musik-test', q, '->', (await searchMusic(q, 5)).map((t) => `${t.title} / ${t.artist} [${t.id}]`).join(' | ')); }
    catch (e) { console.log('musik-test', q, 'FEJL', String(e)); }
  }
  for (const f of [() => deezerSearch('blinding lights'), () => itunes('search?term=blinding%20lights&media=music&entity=song&limit=2&country=dk')]) {
    try { const t = (await f())[0]; const a = await loadAudio(t); console.log('lyd-test', t.id, a.type, a.buf.byteLength); }
    catch (e) { console.log('lyd-test FEJL', String(e)); }
  }
})();
