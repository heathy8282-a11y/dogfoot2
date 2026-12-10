// Cloudflare Pages Function: /api/notes
// Notes live in a KV namespace bound as NOTES, one key per writer ("note:<id>").
// A writer is identified by a random secret token kept in their browser; the note id is a hash of it,
// so only the browser that wrote a note can change or remove it.
const COLORS = ['c0', 'c1', 'c2', 'c3'];
const STICKERS = ['s0', 's1', 's2', 's3', 's4', 's5'];
const MAX_NOTES = 1000;
const MAX_LIKES = 500;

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

// The board owner proves who they are with ADMIN_KEY, a secret set in the Cloudflare dashboard.
// Both sides are hashed first so the comparison takes the same time whatever the guess.
const sameSecret = async (given, expected) => {
  if (!given || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
};

const readBody = async (request) => {
  try {
    return await request.json();
  } catch {
    return null;
  }
};

// Passwords may be Korean, so the key travels in the JSON body (HTTP headers only carry Latin-1),
// and both sides are trimmed and NFC-normalised (Korean typed on a Mac arrives decomposed).
const cleanSecret = (s) => String(s ?? '').trim().normalize('NFC');

const handleAdmin = async (request, env, kv) => {
  const body = await readBody(request);
  if (!body) return json({ error: 'bad-request' }, 400);
  const given = cleanSecret(body.key ?? request.headers.get('x-admin-key'));
  if (!(await sameSecret(given, cleanSecret(env.ADMIN_KEY)))) {
    return json({ error: env.ADMIN_KEY ? 'not-admin' : 'no-admin-key-set' }, 401);
  }
  if (body.op === 'check') return json({ ok: true });
  if (body.op === 'delete') {
    const id = String(body.id || '');
    if (!/^[0-9a-f]{16}$/.test(id)) return json({ error: 'bad-id' }, 400);
    await kv.delete('note:' + id);
    await forgetNotes();
    return json({ ok: true });
  }
  if (body.op === 'to') {
    const to = String(body.to ?? '').trim().slice(0, 24);
    if (!to) return json({ error: 'empty' }, 400);
    await kv.put('meta', JSON.stringify({ to }));
    return json({ to });
  }
  return json({ error: 'unknown-op' }, 400);
};

export async function onRequest({ request, env }) {
  const kv = env.NOTES;
  if (!kv) return json({ error: 'no-storage' }, 503);

  if (request.method === 'GET') {
    const [notes, meta] = await Promise.all([cachedNotes(kv), kv.get('meta', 'json')]);
    return json({ notes, to: meta?.to || null });
  }

  const action = new URL(request.url).searchParams.get('action');
  if (request.method === 'POST' && action === 'admin') return handleAdmin(request, env, kv);

  const token = tokenOf(request);
  if (!token) return json({ error: 'no-token' }, 401);
  const id = await idOf(token);
  const key = 'note:' + id;

  // POST ?action=like toggles this visitor's heart on any note; likes holds the ids of who pressed it.
  if (request.method === 'POST' && action === 'like') {
    const body = await readBody(request);
    const noteId = String(body?.id || '');
    if (!/^[0-9a-f]{16}$/.test(noteId)) return json({ error: 'bad-id' }, 400);
    const old = await kv.get('note:' + noteId, 'json');
    if (!old) return json({ error: 'not-found' }, 404);
    const likes = Array.isArray(old.likes) ? old.likes.filter((v) => typeof v === 'string') : [];
    const at = likes.indexOf(id);
    if (at >= 0) likes.splice(at, 1);
    else if (likes.length >= MAX_LIKES) return json({ error: 'too-many-likes' }, 409);
    else likes.push(id);
    const note = { ...old, likes };
    await kv.put('note:' + noteId, JSON.stringify(note));
    await forgetNotes();
    return json({ note: { id: noteId, ...note } });
  }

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
      likes: old?.likes,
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
