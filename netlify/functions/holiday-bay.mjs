// netlify/functions/holiday-bay.mjs
//
// Private screening of "Holiday Bay" at negrislebrum.com/holiday-bay.
//   POST /api/holiday-bay/signin  { name, email }  → saves the sign-in, sets a 30-day session cookie
//   GET  /api/holiday-bay/access                   → returns the video embed only if the cookie is valid
//
// Sign-ins (name, email, date) are kept in the "holiday-bay-signins" blob store.
// Sessions are random tokens kept in the "holiday-bay-sessions" store; the cookie only holds the token.
// The video ID lives here, so it never appears in the page before sign-in.
import { getStore } from '@netlify/blobs';

const VIDEO_ID = 'vPijb8dWadM';
const EMBED_URL = `https://www.youtube-nocookie.com/embed/${VIDEO_ID}?rel=0&modestbranding=1`;
const COOKIE = 'nl_hb_session';
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const signins = () => getStore({ name: 'holiday-bay-signins', consistency: 'strong' });
const sessions = () => getStore({ name: 'holiday-bay-sessions', consistency: 'strong' });

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });

function readCookie(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

async function validSession(req) {
  const token = readCookie(req, COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const s = await sessions().get(token, { type: 'json' });
  if (!s || !s.expires || s.expires < Date.now()) return null;
  return s;
}

function newToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export default async (req) => {
  const path = new URL(req.url).pathname;

  if (path.endsWith('/access') && req.method === 'GET') {
    const s = await validSession(req);
    if (!s) return json({ ok: false }, 401);
    return json({ ok: true, name: s.name, embed: EMBED_URL });
  }

  if (path.endsWith('/signin') && req.method === 'POST') {
    let body;
    try { body = await req.json(); } catch { return json({ ok: false, error: 'Invalid request.' }, 400); }
    const name = String(body?.name || '').trim().slice(0, 80);
    const email = String(body?.email || '').trim().toLowerCase().slice(0, 200);
    if (!name) return json({ ok: false, error: 'Please enter your first name.' }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: 'Please enter a valid email.' }, 400);

    const date = new Date().toISOString();
    const token = newToken();
    await Promise.all([
      signins().setJSON(`${date}_${token.slice(0, 8)}`, { name, email, date }),
      sessions().setJSON(token, { name, email, created: date, expires: Date.now() + MAX_AGE * 1000 }),
    ]);

    const cookie = `${COOKIE}=${token}; Max-Age=${MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`;
    return json({ ok: true, name, embed: EMBED_URL }, 200, { 'Set-Cookie': cookie });
  }

  return json({ ok: false, error: 'Not found.' }, 404);
};

export const config = {
  path: ['/api/holiday-bay/signin', '/api/holiday-bay/access'],
};
