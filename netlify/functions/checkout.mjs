// netlify/functions/checkout.mjs
//
// On-site checkout for negrislebrum.com, paid through Square.
// The page calls:
//   GET  /api/checkout/config → { ready, applicationId, locationId, environment, catalog }
//   POST /api/checkout/code   → checks a promo code for a piece and returns the new total
//   POST /api/checkout        → charges the card / wallet token and returns the order
//   POST /api/checkout/cart   → saves the shopper's cart (email, piece, size, total) for the abandoned-cart reminder
//   GET  /api/checkout/cart?id=… → returns a saved cart so the reminder's link can restore it
//
// ABANDONED CARTS live in Netlify Blobs (store "abandoned-carts", one entry per cart id).
// netlify/functions/cart-reminders.mjs emails one reminder per unpaid cart; a paid order deletes its cart.
//
// KEYS: Netlify → Site configuration → Environment variables
//   SQUARE_APPLICATION_ID   (from the Square Developer dashboard)
//   SQUARE_ACCESS_TOKEN     (never put this in the page or this file)
//   SQUARE_ENVIRONMENT      "production" or "sandbox"
//   SQUARE_LOCATION_ID      optional — if it's empty, the first active Square location is used
//
// PRICES live here, not in the page. The page's prices are for display only; whatever the
// browser sends, the customer is charged the amount below. When a price changes, change it
// here AND in the product list in index.html. Amounts are in cents (USD).
// To offer colors on a piece, add colors:['Emerald','Black'] — the product panel shows them.
//
// PROMO CODES live in CODES below. Each use is recorded in Netlify Database (coupon_redemptions)
// so per-customer and total limits hold across every order.
// KNIT75 (private knit code) keeps its per-piece / per-size counts in Netlify Blobs
// (store "knit75-redemptions") instead — see knitLimit() below.

import { getDatabase } from '@netlify/database';
import { getStore } from '@netlify/blobs';

const ONE = ['One Size'];
const SMLXL = ['S', 'M', 'L', 'XL'];
const XSXL = ['XS', 'S', 'M', 'L', 'XL'];
// NL Live preorders close Dec 15, 2026, 11:59 PM Central.
const PREORDER_CLOSE = Date.parse('2026-12-15T23:59:59-06:00');

// Holiday Season: The Vault 50% off, VAULT25 and KNIT75 run through Dec 20, 2026, 11:59 PM Central
// (America/Chicago, CST). From this moment Vault pieces are charged their regular price and both codes stop working.
const HOLIDAY_END = Date.parse('2026-12-21T06:00:00Z');

// The price charged now: a piece with saleEnds goes back to its regular price once the sale has ended.
function current(item) {
  return item && item.saleEnds && Date.now() >= item.saleEnds ? { ...item, amount: item.regular } : item;
}

const CATALOG = {
  // Black Friday prices — Ready-to-Wear 35% off (Emerald Rose Suit and Mini 50% off), The Vault 50% off,
  // rounded down to end in 5. Regular prices are the "was" values in index.html, shown struck through there.
  // Ready-to-Wear
  'pinstripe-petal-suit':  { name: 'The Pinstripe Petal Suit',               amount: 83500, sizes: SMLXL },
  'emerald-rose-suit':     { name: 'The Emerald Rose Suit',                  amount: 49500, sizes: SMLXL },
  'noir-suede-suit':       { name: 'The Noir Suit (Vegan Suede)',            amount: 77500, sizes: SMLXL },
  'cognac-suede-jumpsuit': { name: 'The Cognac Jumpsuit (Vegan Suede)',      amount:  51500, sizes: SMLXL },
  'emerald-rose-mini':     { name: 'The Emerald Rose Mini',                  amount:  34500, sizes: SMLXL },
  'patchwork-suede-skirt': { name: 'The Patchwork Skirt (Vegan Suede)',      amount:  28500, sizes: SMLXL },
  'emerald-rose-skirt':    { name: 'The Emerald Rose Skirt',                 amount:  27500, sizes: SMLXL },
  'negris-knit-set':       { name: 'The Houndstooth Mini Skirt',             amount:   8500, sizes: SMLXL },
  // Knitwear
  'n-varsity-knit':        { name: 'The N Varsity Knit — Unisex',            amount:  22500, sizes: ['M', 'L'], colors: ['Black', 'Red'] },
  'no-war-knit':           { name: 'The No War Knit',                        amount:  25000, sizes: ['M', 'L', 'XL'] },
  'negris-originals':      { name: 'NEGRIS Originals',                       amount:  18500, sizes: SMLXL },
  'classic-vest':          { name: 'The Classic Vest',                       amount:   7800, sizes: ['M', 'L'] },
  'logo-sweater':          { name: 'The Logo Sweater',                       amount:  18500, sizes: ['M', 'L', 'XL'] },
  // The Vault — 50% off through HOLIDAY_END (regular: the price after it, the "was" price in index.html)
  // stock: per-size inventory is kept in Netlify Database (inventory table); usOnly: ships within the US only.
  'oscar-gold-jumpsuit':   { name: 'The Oscar Gold Jumpsuit',                amount:  18750, regular: 37500, saleEnds: HOLIDAY_END, sizes: ['S', 'M', 'L'], stock: true, usOnly: true },
  'elephant-ear-suit':     { name: 'Velvet & Brocade Elephant Collar Suit',  amount:  39500, regular: 79500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'biker-set':             { name: 'Emerald Moto Set',                       amount:  29500, regular: 59500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'sarahs-dress':          { name: "Sarah's Dress",                          amount:  29500, regular: 59500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'pearl-satin-set':       { name: 'The Emerald Velvet Trouser',             amount:   9500, regular: 19500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'cowl-neck-dress':       { name: 'The Cowl-Neck Dress',                    amount:  25500, regular: 52500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'curtain-dress':         { name: 'Noir Satin Drape Dress',                 amount:  24500, regular: 49500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'audrey':                { name: 'The Audrey',                             amount:  23500, regular: 47500, saleEnds: HOLIDAY_END, sizes: SMLXL },
  'funkadelic':            { name: 'The Funkadelic Dress',                   amount:  11500, regular: 24500, saleEnds: HOLIDAY_END, sizes: ['M'] },
  'n-sweater-vest':        { name: 'The N Sweater Vest',                     amount:   7500, regular: 16500, saleEnds: HOLIDAY_END, sizes: ['M', 'L'] },
  'apron-dress':           { name: 'Apron Dress',                            amount:  18500, regular: 37500, saleEnds: HOLIDAY_END, sizes: XSXL },
  'fingerprint-dress':     { name: 'Fingerprint Dress',                      amount:  19500, regular: 39500, saleEnds: HOLIDAY_END, sizes: XSXL },
  'polka-dot-romper-set':  { name: 'Polka Dot Romper Set (with cotton logo socks)', amount: 15500, regular: 32500, saleEnds: HOLIDAY_END, sizes: XSXL },
  // Accessories
  'sport-package':         { name: 'The Holiday Sport Package',              amount:  65000, sizes: ONE },
  'williams-bag':          { name: 'The Williams Bag',                       amount:  59500, sizes: ONE },
  'oval-emerald':          { name: 'The Oval Signature Sunglasses — Emerald', amount: 26500, sizes: ONE },
  'oval-black':            { name: 'The Oval Signature Sunglasses — Black',  amount:  26500, sizes: ONE },
  'petite-black':          { name: 'The Petite Signature Sunglasses',        amount:  24500, sizes: ONE },
  'pickleball-set':        { name: 'The Court Set — Paddle & Vegan Ostrich Case', amount: 29500, sizes: ONE },
  'unity-watch':           { name: 'The Unity Watch',                        amount:  16500, sizes: ONE },
  'sock-compression':      { name: 'The Negris Compression Sock',            amount:   9500, sizes: ONE },
  'sock-crew':             { name: 'The NL Crew Sock',                       amount:   5000, sizes: ONE },
  // NL Live — The Exclusive Preorder (/live). Made to order, no cap. Delivery January–February 2027.
  // Same preorder prices as trunkshowusa.com; checkout for these stops when preorders close.
  'live-01':               { name: 'NL Live Preorder — Look 01',                        amount:  115000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-02':               { name: 'NL Live Preorder — Look 02',                        amount:  115000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-03':               { name: 'NL Live Preorder — Look 03',                        amount:  69500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-04':               { name: 'NL Live Preorder — Look 04',                        amount:  79500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-05':               { name: 'NL Live Preorder — Look 05',                        amount:  59500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-06':               { name: 'NL Live Preorder — Look 06',                        amount:  75000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-07':               { name: 'NL Live Preorder — Look 07',                        amount:  145000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-08':               { name: 'NL Live Preorder — Look 08',                        amount:  165000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-09':               { name: 'NL Live Preorder — Look 09',                        amount:  49500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-10':               { name: 'NL Live Preorder — Look 10',                        amount:  69500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-11':               { name: 'NL Live Preorder — Look 11',                        amount:  89500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-12':               { name: 'NL Live Preorder — The Holiday Set (Look 12)',      amount:  119500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-13':               { name: 'NL Live Preorder — Look 13',                        amount:  55000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-14':               { name: 'NL Live Preorder — Look 14',                        amount:  109500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-15':               { name: 'NL Live Preorder — Look 15',                        amount:  49500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-16':               { name: 'NL Live Preorder — Look 16',                        amount:  163000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-17':               { name: 'NL Live Preorder — Look 17',                        amount:  89500, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-18':               { name: 'NL Live Preorder — Look 18',                        amount:  105000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-19':               { name: 'NL Live Preorder — Look 19',                        amount:  182000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-20':               { name: 'NL Live Preorder — Look 20',                        amount:  75000, sizes: SMLXL, closes: PREORDER_CLOSE },
  'live-21':               { name: 'NL Live Preorder — Look 21',                        amount:  59500, sizes: SMLXL, closes: PREORDER_CLOSE },
};

// The Vault — the pieces VAULT25 applies to.
const VAULT = ['oscar-gold-jumpsuit', 'elephant-ear-suit', 'biker-set', 'sarahs-dress', 'pearl-satin-set', 'cowl-neck-dress', 'curtain-dress',
  'audrey', 'funkadelic', 'n-sweater-vest', 'apron-dress', 'fingerprint-dress', 'polka-dot-romper-set'];

// The knit pieces KNIT75 applies to.
const KNIT = ['logo-sweater', 'negris-originals', 'n-varsity-knit', 'no-war-knit', 'classic-vest'];

// off: cents taken off the item, price: { id: cents } the item is sold for under the code, or pct: percent off the sale price, rounded down to end in 5 or 0.
// One code per order, so codes never combine. expires (optional): the code stops working at this moment.
// limit (optional): total uses; once reached, the listed pieces are sold out. perCustomer: uses per email address.
// Codes with a limit or perCustomer are recorded in coupon_redemptions; codes without them are not.
const CODES = {
  SPORT: {
    items: ['sport-package'], off: 37500, freeShipping: true, limit: 6, perCustomer: 1,
    expires: Date.parse('2026-11-24T06:00:00Z'), // 11:59 PM CST Nov 23 is the last valid minute
    soldOut: 'The Holiday Sport Package is sold out.',
  },
  // Holiday Season: an extra 25% off Vault pieces only. No use limit.
  VAULT25: {
    items: VAULT, pct: 25,
    expires: HOLIDAY_END, // 11:59 PM CST Dec 20 is the last valid minute
  },
  // Holiday Season, private (never shown on the site): knit pieces at a set price.
  // Counts carry over from Black Friday: uses already recorded still count against blobLimit.
  // blobLimit: uses per piece, or per size ({ M: 5, L: 2 }); counted in Netlify Blobs. When a piece or
  // size is used up, only the code stops working for it — the piece can still be bought at full price.
  KNIT75: {
    items: KNIT,
    price: { 'logo-sweater': 7500, 'negris-originals': 7500, 'n-varsity-knit': 7500, 'no-war-knit': 7500, 'classic-vest': 4500 },
    blobLimit: { 'logo-sweater': 10, 'negris-originals': 10, 'n-varsity-knit': 10, 'no-war-knit': 10, 'classic-vest': { M: 5, L: 2 } },
    soldOut: 'This offer has sold out for this item.',
    expires: HOLIDAY_END, // 11:59 PM CST Dec 20 is the last valid minute
  },
};

// Cents a code takes off an item: a fixed amount, or a percent with the new price rounded down to end in 5 or 0.
function discountFor(c, item, id) {
  if (c.price) return Object.prototype.hasOwnProperty.call(c.price, id) ? Math.max(0, item.amount - c.price[id]) : 0;
  if (c.pct) return item.amount - Math.floor((item.amount * (100 - c.pct)) / 100 / 500) * 500;
  return c.off || 0;
}
const tracked = (c) => !!(c.limit || c.perCustomer);

// An unpaid hold on a code use is released after this long (a checkout that never finished).
const HOLD_MINUTES = 15;

let database = null;
function db() { return database || (database = getDatabase()); }

// Uses that count against a code's limit: paid orders, plus holds for checkouts in progress.
async function codeUses(code) {
  const rows = await db().sql`
    SELECT count(*)::int AS n FROM coupon_redemptions
    WHERE code = ${code} AND (status = 'paid' OR created_at > now() - make_interval(mins => ${HOLD_MINUTES}))`;
  return rows[0].n;
}

// Pieces that are sold out because their code has reached its limit.
async function soldOut() {
  const out = {};
  for (const [code, c] of Object.entries(CODES)) {
    if (!c.limit) continue;
    if ((await codeUses(code)) >= c.limit) c.items.forEach((id) => { out[id] = c.soldOut; });
  }
  return out;
}

function checkCode(id, raw) {
  const code = str(raw, 30).toUpperCase();
  const c = Object.prototype.hasOwnProperty.call(CODES, code) ? CODES[code] : null;
  if (!c) return { error: 'That code isn’t valid.' };
  if (c.expires && Date.now() >= c.expires) return { error: 'Code ' + code + ' has expired.' };
  if (!c.items.includes(id)) return { error: 'Code ' + code + ' doesn’t apply to this piece.' };
  return { code, c };
}

// Holds one use of the code for this email before the card is charged. Returns the hold's id or an error.
async function holdCode(code, c, email, key, itemId) {
  const client = await db().pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['coupon:' + code]);
    const mine = await client.query(
      `SELECT id, idempotency_key, status, created_at > now() - make_interval(mins => $3) AS fresh
       FROM coupon_redemptions WHERE code = $1 AND email = $2`, [code, email, HOLD_MINUTES]);
    const row = mine.rows[0];
    if (row && row.idempotency_key === key) { await client.query('COMMIT'); return { id: row.id }; } // a retry of the same order
    if (row && (row.status === 'paid' || row.fresh)) {
      await client.query('ROLLBACK');
      return { error: 'Code ' + code + ' has already been used with this email.' };
    }
    if (row) await client.query('DELETE FROM coupon_redemptions WHERE id = $1', [row.id]);
    const used = await client.query(
      `SELECT count(*)::int AS n FROM coupon_redemptions
       WHERE code = $1 AND (status = 'paid' OR created_at > now() - make_interval(mins => $2))`, [code, HOLD_MINUTES]);
    if (c.limit && used.rows[0].n >= c.limit) { await client.query('ROLLBACK'); return { error: c.soldOut, soldOut: true }; }
    const ins = await client.query(
      `INSERT INTO coupon_redemptions (code, email, item_id, idempotency_key) VALUES ($1, $2, $3, $4) RETURNING id`,
      [code, email, itemId, key]);
    await client.query('COMMIT');
    return { id: ins.rows[0].id };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ---------- KNIT75 redemption counts (Netlify Blobs) ----------
// One blob per counted bucket (a piece, or a piece + size): { uses: { [idempotencyKey]: { status, at, paymentId } } }.
// A use counts while it's paid or a fresh hold (HOLD_MINUTES). Writes are conditional on the blob's ETag,
// so two checkouts can never both take the last use.
const knitStore = () => getStore({ name: 'knit75-redemptions', consistency: 'strong' });

// The bucket and limit for this piece and size, or null if the code has no blob limit.
function knitLimit(c, id, size) {
  const l = c.blobLimit && c.blobLimit[id];
  if (l == null) return null;
  if (typeof l === 'number') return { key: id, limit: l };
  return { key: id + '__' + size, limit: Object.prototype.hasOwnProperty.call(l, size) ? l[size] : 0 };
}
const liveUse = (u) => u.status === 'paid' || Date.now() - u.at < HOLD_MINUTES * 60000;
const liveCount = (data) => Object.values((data && data.uses) || {}).filter(liveUse).length;

async function knitCount(key) {
  const data = await knitStore().get(key, { type: 'json' });
  return liveCount(data);
}

// Is the code still available for this piece (and size)? Without a size, a per-size piece is
// available while any of its sizes is.
async function knitAvailable(c, id, size) {
  const l = c.blobLimit && c.blobLimit[id];
  if (l == null) return true;
  if (typeof l === 'object' && !Object.prototype.hasOwnProperty.call(l, size)) {
    for (const s of Object.keys(l)) if ((await knitCount(id + '__' + s)) < l[s]) return true;
    return false;
  }
  const b = knitLimit(c, id, size);
  return (await knitCount(b.key)) < b.limit;
}

// Read-modify-write on one bucket, retried when another checkout wrote it first.
// change(data) edits data in place and returns { result, write }.
async function knitUpdate(key, change) {
  const store = knitStore();
  for (let i = 0; i < 10; i++) {
    const cur = await store.getWithMetadata(key, { type: 'json' });
    const data = cur && cur.data && typeof cur.data === 'object' ? cur.data : { uses: {} };
    data.uses = data.uses || {};
    const { result, write } = change(data);
    if (!write) return result;
    const w = await store.setJSON(key, data, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (w.modified) return result;
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 120));
  }
  throw new Error('KNIT75 count busy');
}

// Holds one use for this checkout attempt; a retry with the same key reuses its hold.
function holdKnit(b, key) {
  return knitUpdate(b.key, (data) => {
    for (const [k, u] of Object.entries(data.uses)) if (!liveUse(u)) delete data.uses[k];
    if (data.uses[key]) return { result: { ok: true }, write: false };
    if (liveCount(data) >= b.limit) return { result: { soldOut: true }, write: false };
    data.uses[key] = { status: 'pending', at: Date.now() };
    return { result: { ok: true }, write: true };
  });
}
function releaseKnit(b, key) {
  return knitUpdate(b.key, (data) => {
    if (!data.uses[key] || data.uses[key].status === 'paid') return { write: false };
    delete data.uses[key];
    return { write: true };
  }).catch((e) => console.error('KNIT75 release failed', e && e.message));
}
function paidKnit(b, key, paymentId) {
  return knitUpdate(b.key, (data) => {
    data.uses[key] = { status: 'paid', at: Date.now(), paymentId };
    return { write: true };
  }).catch((e) => console.error('KNIT75 use not recorded', paymentId, e && e.message));
}

// Sizes with no stock left, per piece: { id: ['M'] }. Counts are never sent to the page.
async function soldOutSizes() {
  if (!Object.values(CATALOG).some((i) => i.stock)) return {};
  const rows = await db().sql`SELECT item_id, size FROM inventory WHERE stock <= 0`;
  const out = {};
  rows.forEach((r) => { (out[r.item_id] = out[r.item_id] || []).push(r.size); });
  return out;
}

// Takes one unit of this size off stock for the checkout attempt (a retry with the same key reuses it).
async function holdStock(itemId, size, key) {
  const client = await db().pool.connect();
  try {
    await client.query('BEGIN');
    const mine = await client.query('SELECT item_id, size FROM inventory_holds WHERE idempotency_key = $1', [key]);
    if (mine.rows[0]) {
      await client.query('COMMIT');
      return mine.rows[0].item_id === itemId && mine.rows[0].size === size ? { ok: true } : { error: 'Something went wrong. Please try again.' };
    }
    const took = await client.query(
      'UPDATE inventory SET stock = stock - 1 WHERE item_id = $1 AND size = $2 AND stock > 0 RETURNING stock', [itemId, size]);
    if (!took.rows[0]) { await client.query('ROLLBACK'); return { soldOut: true }; }
    await client.query('INSERT INTO inventory_holds (idempotency_key, item_id, size) VALUES ($1, $2, $3)', [key, itemId, size]);
    await client.query('COMMIT');
    return { ok: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// A failed payment puts its unit back.
async function releaseStock(key) {
  const client = await db().pool.connect();
  try {
    await client.query('BEGIN');
    const del = await client.query(
      `DELETE FROM inventory_holds WHERE idempotency_key = $1 AND status = 'pending' RETURNING item_id, size`, [key]);
    if (del.rows[0]) {
      await client.query('UPDATE inventory SET stock = stock + 1 WHERE item_id = $1 AND size = $2', [del.rows[0].item_id, del.rows[0].size]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Stock release failed', e && e.message);
  } finally {
    client.release();
  }
}

const SQUARE_VERSION = '2025-01-23';

let cachedLocation = null;

function env() {
  const environment = (process.env.SQUARE_ENVIRONMENT || 'sandbox').trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
  return {
    applicationId: (process.env.SQUARE_APPLICATION_ID || '').trim(),
    accessToken: (process.env.SQUARE_ACCESS_TOKEN || '').trim(),
    locationId: (process.env.SQUARE_LOCATION_ID || '').trim(),
    environment,
    base: environment === 'production' ? 'https://connect.squareup.com' : 'https://connect.squareupsandbox.com',
  };
}

async function square(cfg, path, init = {}) {
  const res = await fetch(cfg.base + path, {
    ...init,
    headers: {
      'Authorization': 'Bearer ' + cfg.accessToken,
      'Square-Version': SQUARE_VERSION,
      'Content-Type': 'application/json',
    },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// SQUARE_LOCATION_ID if set; otherwise the first active location that can take cards.
async function locationId(cfg) {
  if (cfg.locationId) return cfg.locationId;
  if (cachedLocation) return cachedLocation;
  const r = await square(cfg, '/v2/locations');
  if (!r.ok) {
    console.error('Square locations lookup failed', r.status, JSON.stringify(r.data.errors || []));
    return null;
  }
  const active = (r.data.locations || []).filter((l) => l.status === 'ACTIVE');
  const pick = active.find((l) => (l.capabilities || []).includes('CREDIT_CARD_PROCESSING')) || active[0];
  cachedLocation = pick ? pick.id : null;
  return cachedLocation;
}

function publicCatalog() {
  const out = {};
  for (const [id, raw] of Object.entries(CATALOG)) {
    const item = current(raw);
    out[id] = { name: item.name, amount: item.amount, sizes: item.sizes, colors: item.colors || [], usOnly: !!item.usOnly };
  }
  return out;
}

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

// ---------- abandoned carts ----------
const carts = () => getStore({ name: 'abandoned-carts', consistency: 'strong' });
const CART_ID = /^[A-Za-z0-9-]{8,45}$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// Saves the cart once the shopper has entered an email. Names and prices come from CATALOG, never the page.
async function saveCart(body) {
  const cartId = str(body.cartId, 45);
  const email = str(body.email, 120).toLowerCase();
  if (!CART_ID.test(cartId) || !EMAIL.test(email)) return Response.json({ ok: false }, { status: 400 });
  const id = str(body.id, 60);
  const item = Object.prototype.hasOwnProperty.call(CATALOG, id) ? current(CATALOG[id]) : null;
  if (!item) return Response.json({ ok: false }, { status: 400 });
  const size = item.sizes.includes(str(body.size, 20)) ? str(body.size, 20) : '';
  const color = (item.colors || []).includes(str(body.color, 40)) ? str(body.color, 40) : '';
  const promo = str(body.code, 30) ? checkCode(id, body.code) : null;
  const code = promo && !promo.error ? promo.code : '';
  const price = item.amount - (code ? discountFor(promo.c, item, id) : 0);
  const image = /^[a-z0-9-]{1,60}$/.test(str(body.image, 60)) ? str(body.image, 60) : '';
  const items = [{ id, name: item.name, size, color, price, image }];
  const store = carts();
  const prev = await store.get(cartId, { type: 'json' }).catch(() => null);
  const now = new Date().toISOString();
  await store.setJSON(cartId, {
    email, items, code, total: price,
    createdAt: (prev && prev.createdAt) || now, updatedAt: now,
    // Once a cart has had its reminder, it never gets another — even if it's saved again.
    ...(prev && prev.reminderSentAt ? { reminderSentAt: prev.reminderSentAt } : {}),
  });
  return Response.json({ ok: true });
}

// Square error codes → words a shopper can act on.
function shopperMessage(errors) {
  const code = (errors && errors[0] && errors[0].code) || '';
  const map = {
    CARD_DECLINED: 'Your card was declined. Please try another card.',
    GENERIC_DECLINE: 'Your card was declined. Please try another card.',
    INSUFFICIENT_FUNDS: 'Your card was declined for insufficient funds.',
    CVV_FAILURE: 'The security code didn’t match. Please check it and try again.',
    INVALID_CVV: 'The security code didn’t match. Please check it and try again.',
    ADDRESS_VERIFICATION_FAILURE: 'The billing ZIP / postal code didn’t match your card.',
    INVALID_POSTAL_CODE: 'The billing ZIP / postal code didn’t match your card.',
    INVALID_EXPIRATION: 'Please check the card’s expiration date.',
    EXPIRATION_FAILURE: 'Please check the card’s expiration date.',
    CARD_EXPIRED: 'This card has expired. Please try another card.',
    VERIFY_CVV_FAILURE: 'The security code didn’t match. Please check it and try again.',
    VERIFY_AVS_FAILURE: 'The billing ZIP / postal code didn’t match your card.',
    CARD_DECLINED_VERIFICATION_REQUIRED: 'Your bank needs to verify this payment. Please try again.',
    TRANSACTION_LIMIT: 'This payment is over your card’s limit. Please try another card.',
  };
  return map[code] || 'We couldn’t complete the payment. Please try again or use another card.';
}

// ORDER CONFIRMATION EMAIL — sent from here through the EmailJS REST API (never from the browser),
// only after Square returns a COMPLETED payment. A failed email is logged and never fails the checkout.
//   EMAILJS_SERVICE_ID, EMAILJS_ORDER_TEMPLATE_ID, EMAILJS_PUBLIC_KEY, EMAILJS_PRIVATE_KEY (server-side only)
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
const usd = (cents) => '$' + (cents / 100).toFixed(2);

function orderEmailHtml(o) {
  const serif = "font-family:Georgia,'Times New Roman',Times,serif";
  const row = (label, value, strong) => `<tr>
  <td style="padding:6px 0;font-size:14px;color:#555">${esc(label)}</td>
  <td style="padding:6px 0;font-size:14px;text-align:right;${strong ? 'font-weight:bold;color:#000' : 'color:#000'}">${esc(value)}</td>
</tr>`;
  const items = o.items.map((i) => `<tr>
  <td style="padding:14px 0;border-bottom:1px solid #e5e5e5;vertical-align:top">
    <div style="font-size:16px;color:#000">${esc(i.name)}</div>
    <div style="font-size:13px;color:#555;padding-top:4px">Size: ${esc(i.size)}${i.color ? ' · Color: ' + esc(i.color) : ''} · Qty: ${esc(i.quantity)}</div>
  </td>
  <td style="padding:14px 0;border-bottom:1px solid #e5e5e5;vertical-align:top;text-align:right;font-size:15px;color:#000">${esc(usd(i.price))}</td>
</tr>`).join('');
  const a = o.address;
  const addr = [a.name, a.address1, a.address2, [a.city, a.state].filter(Boolean).join(', ') + (a.postal ? ' ' + a.postal : ''), a.country]
    .filter(Boolean).map(esc).join('<br>');
  return `<div style="background:#ffffff;margin:0;padding:32px 16px;${serif};color:#000">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;margin:0 auto;border-collapse:collapse;${serif}">
  <tr><td style="text-align:center;padding:8px 0 24px;border-bottom:2px solid #000">
    <div style="font-size:26px;letter-spacing:8px;color:#000">NEGRIS LEBRUM</div>
  </td></tr>
  <tr><td style="padding:28px 0 8px">
    <div style="font-size:20px;color:#000">Thank you for your order, ${esc(o.firstName)}.</div>
    <div style="font-size:14px;color:#555;padding-top:8px">Your order is confirmed. Order number <strong style="color:#000">#${esc(o.orderNumber)}</strong></div>
  </td></tr>
  <tr><td style="padding:16px 0 0">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;${serif}">${items}</table>
  </td></tr>
  <tr><td style="padding:12px 0">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;${serif}">
      ${o.code ? row('Discount code ' + o.code, '−' + usd(o.discount)) : ''}
      ${o.code ? row('You saved', usd(o.discount)) : ''}
      ${row('Shipping', o.shipping)}
      <tr><td colspan="2" style="border-top:1px solid #000;padding:0;height:1px;line-height:1px;font-size:1px">&nbsp;</td></tr>
      ${row('Total', usd(o.total), true)}
    </table>
  </td></tr>
  ${o.preorder ? `<tr><td style="padding:8px 0 16px;font-size:14px;color:#000;font-style:italic">Pre-order items ship January–February 2027.</td></tr>` : ''}
  <tr><td style="padding:16px 0;border-top:1px solid #e5e5e5">
    <div style="font-size:12px;letter-spacing:2px;color:#555;padding-bottom:6px">SHIPPING TO</div>
    <div style="font-size:14px;line-height:1.6;color:#000">${addr}</div>
  </td></tr>
  ${o.receiptUrl ? `<tr><td style="padding:8px 0 24px">
    <a href="${esc(o.receiptUrl)}" style="display:inline-block;background:#000;color:#fff;text-decoration:none;padding:12px 24px;font-size:13px;letter-spacing:2px">VIEW RECEIPT</a>
  </td></tr>` : ''}
  <tr><td style="padding:20px 0 0;border-top:2px solid #000;text-align:center;font-size:13px;color:#555">
    Questions? Reply to this email or write <a href="mailto:staff@negrislebrum.com" style="color:#000">staff@negrislebrum.com</a>.
  </td></tr>
</table>
</div>`;
}

async function sendOrderEmail(o) {
  const keys = ['EMAILJS_SERVICE_ID', 'EMAILJS_ORDER_TEMPLATE_ID', 'EMAILJS_PUBLIC_KEY', 'EMAILJS_PRIVATE_KEY'];
  const missing = keys.filter((k) => !process.env[k]);
  if (missing.length) throw new Error('Missing env vars: ' + missing.join(', '));
  const res = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      service_id: process.env.EMAILJS_SERVICE_ID,
      template_id: process.env.EMAILJS_ORDER_TEMPLATE_ID,
      user_id: process.env.EMAILJS_PUBLIC_KEY,
      accessToken: process.env.EMAILJS_PRIVATE_KEY,
      template_params: {
        to_email: o.email,
        subject: 'Your Negris LeBrum order is confirmed – #' + o.orderNumber,
        message_html: orderEmailHtml(o),
      },
    }),
  });
  if (!res.ok) throw new Error('EmailJS ' + res.status + ' ' + (await res.text().catch(() => '')).slice(0, 200));
}

export default async (req) => {
  const cfg = env();
  const url = new URL(req.url);

  if (url.pathname.endsWith('/cart')) {
    try {
      if (req.method === 'GET') {
        const cartId = str(url.searchParams.get('id') || '', 45);
        const cart = CART_ID.test(cartId) ? await carts().get(cartId, { type: 'json' }) : null;
        if (!cart) return Response.json({ ok: false }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
        return Response.json({ ok: true, email: cart.email, code: cart.code || '',
          items: cart.items.map((i) => ({ id: i.id, size: i.size, color: i.color, image: i.image })) },
        { headers: { 'Cache-Control': 'no-store' } });
      }
      if (req.method === 'POST') {
        let b; try { b = await req.json(); } catch { b = null; }
        return b && typeof b === 'object' ? await saveCart(b) : Response.json({ ok: false }, { status: 400 });
      }
    } catch (e) {
      console.error('Cart save/load failed', e && e.message);
      return Response.json({ ok: false }, { status: 500 });
    }
    return Response.json({ error: 'Method not allowed' }, { status: 405 });
  }

  if (req.method === 'GET') {
    if (!url.pathname.endsWith('/config')) return Response.json({ error: 'Not found' }, { status: 404 });
    if (!cfg.applicationId || !cfg.accessToken) return Response.json({ ready: false });
    const loc = await locationId(cfg);
    if (!loc) return Response.json({ ready: false });
    let sold = {};
    try { sold = await soldOut(); } catch (e) { console.error('Sold-out check failed', e && e.message); }
    let soldSizes = {};
    try { soldSizes = await soldOutSizes(); } catch (e) { console.error('Stock check failed', e && e.message); }
    return Response.json(
      { ready: true, applicationId: cfg.applicationId, locationId: loc, environment: cfg.environment, catalog: publicCatalog(), soldOut: sold, soldOutSizes: soldSizes },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (req.method !== 'POST') return Response.json({ error: 'Method not allowed' }, { status: 405 });
  if (!cfg.applicationId || !cfg.accessToken) {
    return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });
  }

  let body;
  try { body = await req.json(); } catch { body = null; }
  if (!body || typeof body !== 'object') return Response.json({ ok: false, error: 'Something went wrong. Please try again.' }, { status: 400 });

  // The item, size and color must match the server list. Price comes only from CATALOG.
  const id = str(body.id, 60);
  const item = Object.prototype.hasOwnProperty.call(CATALOG, id) ? current(CATALOG[id]) : null;
  if (!item) return Response.json({ ok: false, error: 'This piece isn’t available for checkout.' }, { status: 400 });
  if (item.closes && Date.now() > item.closes) {
    return Response.json({ ok: false, error: 'Preorders for this look closed December 15, 2026.' }, { status: 410 });
  }

  // Pieces whose code has reached its limit can't be bought; a code must be valid for the piece.
  let sold = {};
  if (Object.values(CODES).some((c) => c.limit && c.items.includes(id))) try { sold = await soldOut(); } catch (e) {
    console.error('Sold-out check failed', e && e.message);
    return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });
  }
  if (sold[id]) return Response.json({ ok: false, soldOut: true, error: sold[id] }, { status: 409 });
  const promo = str(body.code, 30) ? checkCode(id, body.code) : null;
  if (promo && promo.error) return Response.json({ ok: false, error: promo.error }, { status: 400 });

  if (url.pathname.endsWith('/code')) {
    if (promo && promo.c.blobLimit) {
      let open;
      try { open = await knitAvailable(promo.c, id, str(body.size, 20)); } catch (e) {
        console.error('KNIT75 count check failed', e && e.message);
        return Response.json({ ok: false, error: 'We couldn’t check that code. Please try again.' }, { status: 503 });
      }
      if (!open) return Response.json({ ok: false, error: promo.c.soldOut }, { status: 409 });
    }
    return Response.json({
      ok: true, code: promo ? promo.code : '', discount: promo ? discountFor(promo.c, item, id) : 0,
      amount: item.amount - (promo ? discountFor(promo.c, item, id) : 0), freeShipping: !!(promo && promo.c.freeShipping),
    });
  }
  const size = str(body.size, 20);
  if (!item.sizes.includes(size)) return Response.json({ ok: false, error: 'Please choose an available size.' }, { status: 400 });
  const colors = item.colors || [];
  const color = str(body.color, 40);
  if (colors.length && !colors.includes(color)) return Response.json({ ok: false, error: 'Please choose an available color.' }, { status: 400 });

  const sourceId = str(body.sourceId, 512);
  if (!sourceId) return Response.json({ ok: false, error: 'Please check your payment details.' }, { status: 400 });

  const b = body.buyer && typeof body.buyer === 'object' ? body.buyer : {};
  const buyer = {
    givenName: str(b.givenName, 60), familyName: str(b.familyName, 60), email: str(b.email, 120), phone: str(b.phone, 30),
    address1: str(b.address1, 120), address2: str(b.address2, 120), city: str(b.city, 60), state: str(b.state, 60),
    postal: str(b.postal, 20), country: /^[A-Z]{2}$/.test(str(b.country, 2).toUpperCase()) ? str(b.country, 2).toUpperCase() : 'US',
  };
  if (item.usOnly && buyer.country !== 'US') {
    return Response.json({ ok: false, error: 'This piece ships within the United States only.' }, { status: 400 });
  }
  if (!buyer.givenName || !buyer.familyName || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(buyer.email) || !buyer.address1 || !buyer.city || !buyer.postal) {
    return Response.json({ ok: false, error: 'Please complete your name, email and shipping address.' }, { status: 400 });
  }

  const loc = await locationId(cfg);
  if (!loc) return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });

  // The browser keeps one key per order attempt, so a retried request can never charge twice.
  const key = str(body.idempotencyKey, 45);
  const idempotencyKey = /^[A-Za-z0-9-]{8,45}$/.test(key) ? key : crypto.randomUUID();

  const address = {
    address_line_1: buyer.address1,
    ...(buyer.address2 ? { address_line_2: buyer.address2 } : {}),
    locality: buyer.city,
    ...(buyer.state ? { administrative_district_level_1: buyer.state } : {}),
    postal_code: buyer.postal,
    country: buyer.country,
    first_name: buyer.givenName,
    last_name: buyer.familyName,
  };
  // Hold one use of the code for this customer before charging; it's released if the payment fails.
  const releaseCodeDb = () => hold ? db().sql`DELETE FROM coupon_redemptions WHERE id = ${hold.id} AND status = 'pending'`.catch(() => {}) : null;
  let hold = null;
  if (promo && tracked(promo.c)) {
    try { hold = await holdCode(promo.code, promo.c, buyer.email.toLowerCase(), idempotencyKey, id); } catch (e) {
      console.error('Code hold failed', e && e.message);
      return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });
    }
    if (hold.error) return Response.json({ ok: false, soldOut: !!hold.soldOut, error: hold.error }, { status: 409 });
  }
  // KNIT75: one use of this piece's (or size's) count is held in Netlify Blobs before charging.
  // Only the code is sold out when the count is used up, so the piece itself stays available.
  const knit = promo ? knitLimit(promo.c, id, size) : null;
  if (knit) {
    let kh;
    try { kh = await holdKnit(knit, idempotencyKey); } catch (e) {
      console.error('KNIT75 hold failed', e && e.message);
      await releaseCodeDb();
      return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });
    }
    if (!kh.ok) { await releaseCodeDb(); return Response.json({ ok: false, error: promo.c.soldOut }, { status: 409 }); }
  }
  const releaseCode = async () => { await releaseCodeDb(); if (knit) await releaseKnit(knit, idempotencyKey); };
  // Limited pieces: one unit of the size is held before charging and put back if the payment fails.
  if (item.stock) {
    let st;
    try { st = await holdStock(id, size, idempotencyKey); } catch (e) {
      console.error('Stock hold failed', e && e.message);
      await releaseCode();
      return Response.json({ ok: false, error: 'Checkout isn’t available right now. Please try again shortly.' }, { status: 503 });
    }
    if (!st.ok) {
      await releaseCode();
      if (st.soldOut) return Response.json({ ok: false, sizeSoldOut: size, error: 'Size ' + size + ' is sold out.' }, { status: 409 });
      return Response.json({ ok: false, error: st.error }, { status: 409 });
    }
  }
  const discount = promo ? discountFor(promo.c, item, id) : 0;
  const amount = item.amount - discount;

  const note = [item.name, 'Size: ' + size, color ? 'Color: ' + color : '',
    promo ? 'Code ' + promo.code + ' (−' + '$' + (discount / 100).toFixed(2) + ')' : '', promo && promo.c.freeShipping ? 'Free shipping' : '',
    buyer.phone ? 'Phone: ' + buyer.phone : '']
    .filter(Boolean).join(' · ').slice(0, 500);

  const payment = {
    idempotency_key: idempotencyKey,
    source_id: sourceId,
    amount_money: { amount, currency: 'USD' },
    location_id: loc,
    autocomplete: true,
    reference_id: id.slice(0, 40),
    note,
    buyer_email_address: buyer.email,
    shipping_address: address,
  };
  const verificationToken = str(body.verificationToken, 1024);
  if (verificationToken) payment.verification_token = verificationToken;

  const r = await square(cfg, '/v2/payments', { method: 'POST', body: JSON.stringify(payment) });
  if (!r.ok || !r.data.payment) {
    console.error('Square payment failed', r.status, JSON.stringify((r.data.errors || []).map((e) => ({ code: e.code, category: e.category }))));
    await releaseCode();
    if (item.stock) await releaseStock(idempotencyKey);
    return Response.json({ ok: false, error: shopperMessage(r.data.errors) }, { status: 402 });
  }

  const p = r.data.payment;
  if (hold) {
    await db().sql`UPDATE coupon_redemptions SET status = 'paid', payment_id = ${p.id} WHERE id = ${hold.id}`
      .catch((e) => console.error('Code use not recorded', p.id, e && e.message));
  }
  if (knit) await paidKnit(knit, idempotencyKey, p.id);
  if (item.stock) {
    await db().sql`UPDATE inventory_holds SET status = 'paid', payment_id = ${p.id} WHERE idempotency_key = ${idempotencyKey}`
      .catch((e) => console.error('Stock sale not recorded', p.id, e && e.message));
  }
  // The order is paid, so its saved cart is deleted and no reminder goes out.
  const cartId = str(body.cartId, 45);
  if (CART_ID.test(cartId)) {
    await carts().delete(cartId).catch((e) => console.error('Paid cart not deleted', cartId, e && e.message));
  }
  // Order confirmation email — only for a COMPLETED payment; a failure is logged and the order still stands.
  if (p.status === 'COMPLETED') {
    const orderNumber = p.receipt_number || p.order_id || p.id;
    try {
      await sendOrderEmail({
        email: buyer.email, firstName: buyer.givenName, orderNumber,
        items: [{ name: item.name, size, color, quantity: 1, price: item.amount }],
        code: promo ? promo.code : '', discount,
        shipping: promo && promo.c.freeShipping ? 'Free' : 'Included',
        total: amount,
        preorder: !!item.closes,
        receiptUrl: p.receipt_url || '',
        address: {
          name: buyer.givenName + ' ' + buyer.familyName, address1: buyer.address1, address2: buyer.address2,
          city: buyer.city, state: buyer.state, postal: buyer.postal, country: buyer.country,
        },
      });
      console.log('Order confirmation email sent', JSON.stringify({ order: orderNumber, payment: p.id, success: true }));
    } catch (e) {
      console.error('Order confirmation email failed', JSON.stringify({ order: orderNumber, payment: p.id, success: false, error: e && e.message }));
    }
  } else {
    console.log('Order confirmation email not sent', JSON.stringify({ payment: p.id, status: p.status }));
  }
  return Response.json({
    ok: true,
    paymentId: p.id,
    status: p.status,
    receiptUrl: p.receipt_url || '',
    item: item.name,
    size,
    color,
    amount,
    code: promo ? promo.code : '',
    discount,
    freeShipping: !!(promo && promo.c.freeShipping),
  });
};

export const config = {
  path: ['/api/checkout', '/api/checkout/config', '/api/checkout/code', '/api/checkout/cart'],
};
