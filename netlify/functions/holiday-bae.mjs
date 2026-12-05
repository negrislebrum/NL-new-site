// netlify/functions/holiday-bae.mjs
//
// Private screening of "Holiday Bae" at negrislebrum.com/holiday-bae.
//   GET  /api/holiday-bae/status                   → { ended } (public; used for the page state and the nav link)
//   POST /api/holiday-bae/signin  { name, email }  → saves the sign-in, sets a 30-day session cookie (no video)
//   GET  /api/holiday-bae/access                   → returns the video ID only if the cookie is valid
//
// The screening ends Sunday, Dec 6, 2026 at 11:59 PM America/Chicago (CST, UTC-6), checked here on the server.
// After that the video ID is never returned to anyone; sign-ins are still saved for the next screening.
//
// Sign-ins (name, email, date) are kept in the "holiday-bay-signins" blob store, and sessions (random tokens;
// the cookie only holds the token) in "holiday-bay-sessions". The store and cookie names are kept from the
// film's earlier "Holiday Bay" page so existing viewers stay signed in.
import { getStore } from '@netlify/blobs';

const VIDEO_ID = 'vPijb8dWadM';
const ENDS_AT = Date.parse('2026-12-06T23:59:00-06:00');
const COOKIE = 'nl_hb_session';
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const signins = () => getStore({ name: 'holiday-bay-signins', consistency: 'strong' });
const sessions = () => getStore({ name: 'holiday-bay-sessions', consistency: 'strong' });

const ended = () => Date.now() >= ENDS_AT;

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

  if (path.endsWith('/status') && req.method === 'GET') {
    return json({ ok: true, ended: ended(), endsAt: new Date(ENDS_AT).toISOString() });
  }

  if (path.endsWith('/access') && req.method === 'GET') {
    if (ended()) return json({ ok: false, ended: true }, 410);
    const s = await validSession(req);
    if (!s) return json({ ok: false, ended: false }, 401);
    if (ended()) return json({ ok: false, ended: true }, 410);
    return json({ ok: true, name: s.name, videoId: VIDEO_ID });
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
    const isEnded = ended();
    await Promise.all([
      signins().setJSON(`${date}_${token.slice(0, 8)}`, { name, email, date, film: 'holiday-bae', afterEnd: isEnded }),
      sessions().setJSON(token, { name, email, created: date, expires: Date.now() + MAX_AGE * 1000 }),
    ]);

    const cookie = `${COOKIE}=${token}; Max-Age=${MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`;
    // No video here: the page then calls /access, which returns the video ID only once the cookie checks out.
    return json({ ok: true, ended: isEnded, name }, 200, { 'Set-Cookie': cookie });
  }

  return json({ ok: false, error: 'Not found.' }, 404);
};

export const config = {
  path: ['/api/holiday-bae/status', '/api/holiday-bae/signin', '/api/holiday-bae/access'],
};
