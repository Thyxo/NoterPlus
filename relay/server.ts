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
    if (Math.random() < 0.05) sweep();
    return json({ rev: r.rev, state: r.state });
  }
  return json({ error: 'method' }, 405);
}

Bun.serve({ port: Number(Bun.env.PORT || 3000), idleTimeout: 255, fetch: handle });
console.log('magic relay klar på port', Bun.env.PORT || 3000);
