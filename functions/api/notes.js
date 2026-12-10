// Cloudflare Pages Function: /api/notes
// Notes live in a KV namespace bound as NOTES, one key per writer ("note:<id>").
// A writer is identified by a random secret token kept in their browser; the note id is a hash of it,
// so only the browser that wrote a note can change or remove it.
const COLORS = ['c0', 'c1', 'c2', 'c3'];
const STICKERS = ['s0', 's1', 's2', 's3', 's4', 's5'];
const MAX_NOTES = 1000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const idOf = async (token) => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
};

const percent = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(100, Math.max(0, v)) * 10) / 10 : null;

const tokenOf = (request) => {
  const t = request.headers.get('x-note-token') || '';
  return /^[A-Za-z0-9_-]{20,100}$/.test(t) ? t : null;
};

const listNotes = async (kv) => {
  const notes = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: 'note:', cursor });
    const values = await Promise.all(page.keys.map((k) => kv.get(k.name, 'json')));
    values.forEach((v, i) => {
      if (v && v.msg) notes.push({ id: page.keys[i].name.slice(5), ...v });
    });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return notes.sort((a, b) => (a.at || 0) - (b.at || 0));
};

// The free KV plan allows only 1,000 list operations a day, so the full list is remembered for 60 seconds:
// in this worker's memory, and in the edge cache where that is available. Any write forgets it.
const LIST_TTL_MS = 60_000;
const CACHE_KEY = new Request('https://notes-cache.internal/list');
let remembered = null; // { at, notes }

const cachedNotes = async (kv) => {
  if (remembered && Date.now() - remembered.at < LIST_TTL_MS) return remembered.notes;
  try {
    const hit = await caches.default.match(CACHE_KEY);
    if (hit) {
      const notes = await hit.json();
      remembered = { at: Date.now(), notes };
      return notes;
    }
  } catch {}
  const notes = await listNotes(kv);
  remembered = { at: Date.now(), notes };
  try {
    await caches.default.put(
      CACHE_KEY,
      new Response(JSON.stringify(notes), { headers: { 'cache-control': `max-age=${LIST_TTL_MS / 1000}` } }),
    );
  } catch {}
  return notes;
};

const forgetNotes = async () => {
  remembered = null;
  try {
    await caches.default.delete(CACHE_KEY);
  } catch {}
};

export async function onRequest({ request, env }) {
  const kv = env.NOTES;
  if (!kv) return json({ error: 'no-storage' }, 503);

  if (request.method === 'GET') return json({ notes: await cachedNotes(kv) });

  const token = tokenOf(request);
  if (!token) return json({ error: 'no-token' }, 401);
  const id = await idOf(token);
  const key = 'note:' + id;

  if (request.method === 'PUT') {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad-request' }, 400);
    }
    const msg = String(body?.msg ?? '').trim().slice(0, 300);
    const from = String(body?.from ?? '').trim().slice(0, 20);
    if (!msg || !from) return json({ error: 'empty' }, 400);

    const old = await kv.get(key, 'json');
    if (!old && (await cachedNotes(kv)).length >= MAX_NOTES) return json({ error: 'full' }, 409);
    const note = {
      msg,
      from,
      c: COLORS.includes(body.c) ? body.c : 'c0',
      s: STICKERS.includes(body.s) ? body.s : 's0',
      at: old?.at || Date.now(),
      edited: Date.now(),
      x: old?.x,
      y: old?.y,
    };
    await kv.put(key, JSON.stringify(note));
    await forgetNotes();
    return json({ note: { id, ...note } });
  }

  // PATCH moves the writer's own note: x and y are percentages of the tree box.
  if (request.method === 'PATCH') {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad-request' }, 400);
    }
    const x = percent(body?.x);
    const y = percent(body?.y);
    if (x === null || y === null) return json({ error: 'bad-position' }, 400);
    const old = await kv.get(key, 'json');
    if (!old) return json({ error: 'not-found' }, 404);
    const note = { ...old, x, y };
    await kv.put(key, JSON.stringify(note));
    await forgetNotes();
    return json({ note: { id, ...note } });
  }

  if (request.method === 'DELETE') {
    await kv.delete(key);
    await forgetNotes();
    return json({ ok: true });
  }

  return json({ error: 'method-not-allowed' }, 405);
}
