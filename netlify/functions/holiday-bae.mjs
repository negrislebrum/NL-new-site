// netlify/functions/holiday-bae.mjs
//
// Private screening of the film Holiday Bae (/holiday-bae).
//   GET  /api/holiday-bae         → { ended, endsAt, signedIn, video? }
//   POST /api/holiday-bae/signin  → saves { name, email } and sets the screening cookie; returns the same shape
//
// The video id is only ever returned from here: when the visitor's cookie matches a saved sign-in AND the
// screening has not ended. After END nobody gets it, even with a valid cookie.
// Sign-ins (name, email, date) are kept in Netlify Blobs (store "holiday-bae-signins", one entry per email);
// sessions (store "holiday-bae-sessions", one entry per cookie id). Each sign-in is also added to the
// site's email list (the "newsletter" Netlify form), including after the screening has ended.

import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';

const VIDEO_ID = 'vPijb8dWadM';
// Sunday, December 6, 2026, 11:59 PM America/Chicago (CST, UTC−6): 11:59 PM is the last minute it plays.
const END = Date.parse('2026-12-07T06:00:00Z');
const COOKIE = 'nl_hb';
const MAX_AGE = 30 * 24 * 60 * 60; // 30 days, in seconds

const signins = () => getStore({ name: 'holiday-bae-signins', consistency: 'strong' });
const sessions = () => getStore({ name: 'holiday-bae-sessions', consistency: 'strong' });

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readCookie(req) {
  const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([a-f0-9]{64})(?:;|$)').exec(req.headers.get('cookie') || '');
  return m ? m[1] : null;
}

async function validSession(req) {
  const id = readCookie(req);
  if (!id) return false;
  const s = await sessions().get(id, { type: 'json' }).catch(() => null);
  return !!(s && s.expires > Date.now());
}

function state(signedIn) {
  const ended = Date.now() >= END;
  return { ended, endsAt: new Date(END).toISOString(), signedIn, ...(signedIn && !ended ? { video: VIDEO_ID } : {}) };
}

const json = (body, init = {}) => Response.json(body, { ...init, headers: { 'Cache-Control': 'no-store', ...(init.headers || {}) } });

// Adds the sign-in to the site's email list (the "newsletter" Netlify form). Never blocks the sign-in.
async function addToList(origin, name, email) {
  try {
    await fetch(origin + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ 'form-name': 'newsletter', name, email, date: new Date().toISOString(), page: '/holiday-bae' }).toString(),
      signal: AbortSignal.timeout(4000),
    });
  } catch (e) {
    console.error('Holiday Bae: email list signup failed', e && e.message);
  }
}

export default async (req) => {
  const url = new URL(req.url);

  if (req.method === 'GET' && !url.pathname.endsWith('/signin')) {
    return json(state(await validSession(req)));
  }
  if (req.method !== 'POST' || !url.pathname.endsWith('/signin')) return json({ error: 'Not found' }, { status: 404 });

  let body;
  try { body = await req.json(); } catch { return json({ error: 'Please enter your name and email.' }, { status: 400 }); }
  const name = str(body && body.name, 80);
  const email = str(body && body.email, 200).toLowerCase();
  if (!name || !EMAIL.test(email)) return json({ error: 'Please enter your first name and a valid email.' }, { status: 400 });

  const now = new Date();
  const key = crypto.createHash('sha256').update(email).digest('hex');
  const prev = await signins().get(key, { type: 'json' }).catch(() => null);
  await signins().setJSON(key, {
    name, email, date: now.toISOString(),
    first: (prev && prev.first) || now.toISOString(),
    count: ((prev && prev.count) || 0) + 1,
  });
  await addToList(url.origin, name, email);

  const id = crypto.randomBytes(32).toString('hex');
  await sessions().setJSON(id, { email, created: now.toISOString(), expires: now.getTime() + MAX_AGE * 1000 });
  const cookie = `${COOKIE}=${id}; Max-Age=${MAX_AGE}; Path=/; Secure; HttpOnly; SameSite=Lax`;
  return json(state(true), { headers: { 'Set-Cookie': cookie } });
};

export const config = {
  path: ['/api/holiday-bae', '/api/holiday-bae/signin'],
};
