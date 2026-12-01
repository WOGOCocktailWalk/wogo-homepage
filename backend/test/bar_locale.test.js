// test/bar_locale.test.js — per-bar email language (migrations/0022):
// routes_bars.locale ('nl'/'en', NOT NULL DEFAULT 'nl') drives which
// language renderBarNotification / renderBarReschedule / renderBarCancellation
// (src/emails.js) render in. Every existing bar is Dutch (the default);
// London bars will be seeded/entered with locale='en'.
//
// Coverage:
//   - the migration itself: ADD COLUMN backfills every pre-existing row 'nl'.
//   - db.js: addBar/updateBar/replaceBars store + normalize locale ('en'
//     stays 'en', anything else — including omitted — becomes 'nl').
//   - logic.js:computeBarArrivals threads bar.locale through to the arrivals
//     it returns, defaulting 'nl' for a bar row/override payload that has
//     none.
//   - emails.js: NL render for all three bar templates (subject + body, the
//     owner's exact spec wording), EN unchanged (byte-for-byte the same
//     copy as before 0022), and the default-to-'nl'-when-missing rule.
//   - end to end: webhook.js:notifyBars/notifyBarsReschedule/
//     notifyBarsCancellation send the right language per bar.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { makeTestDb } from './sqlite-d1-adapter.js';
import * as db from '../src/db.js';
import { listBars, addBar, updateBar, replaceBars, toPositional } from '../src/db.js';
import { computeBarArrivals } from '../src/logic.js';
import { notifyBars, notifyBarsReschedule, notifyBarsCancellation } from '../src/webhook.js';
import { renderBarNotification, renderBarReschedule, renderBarCancellation } from '../src/emails.js';
import { handleAddBar, handleUpdateBar, handleReplaceBars } from '../src/admin_api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const schemaSql = [
  '0001_init.sql', '0003_slot_capacity.sql', '0004_customers_manual_discount.sql',
  '0005_security.sql', '0006_error_log.sql', '0007_admin_audit.sql',
  '0008_failed_email.sql', '0009_webhook_processing_status.sql', '0010_booking_notes.sql',
  '0011_currency_timezone.sql', '0012_map_url_nl.sql',
  '0014_weekday_capacity.sql', '0015_weekday_bars.sql', '0022_bar_locale.sql', '0025_admin_users.sql',
].map((n) => readFileSync(path.join(__dirname, `../migrations/${n}`), 'utf8')).join('\n');

function exec(db_, sql, params = {}) {
  const t = toPositional(sql, params);
  return db_.prepare(t.sql).bind(...t.values).run();
}

function seedRoute(db_, overrides = {}) {
  const route = {
    id: 'testroute', name: 'Test Route', city: 'Testville', price_cents: 2995,
    capacity: 10, max_party: 6, open_days: '[1,2,3,4,5,6,7]', slots: '["19:00"]',
    slot_capacity: '{}', map_url: null, active: 1,
    ...overrides,
  };
  exec(
    db_,
    `INSERT INTO routes (id, name, city, price_cents, capacity, max_party, open_days, slots, slot_capacity, map_url, active)
     VALUES (:id, :name, :city, :price_cents, :capacity, :max_party, :open_days, :slots, :slot_capacity, :map_url, :active)`,
    route
  );
  return route;
}

let sqliteDb;
beforeEach(() => {
  sqliteDb = makeTestDb(schemaSql);
  seedRoute(sqliteDb);
});

const realFetch = global.fetch;
beforeEach(() => { global.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 }); });
afterEach(() => { global.fetch = realFetch; });

// ---------------------------------------------------------------------------
// migrations/0022 — backfill
// ---------------------------------------------------------------------------

describe('migrations/0022_bar_locale — backfill', () => {
  test('a bar row inserted before this migration existed (no locale given) backfills to "nl"', async () => {
    // Explicit column list omitting locale, exactly like every routes_bars
    // row written before 0022 existed.
    exec(
      sqliteDb,
      `INSERT INTO routes_bars (route_id, ord, bar_name, bar_email, minutes_offset)
       VALUES (:route_id, :ord, :bar_name, :bar_email, :minutes_offset)`,
      { route_id: 'testroute', ord: 1, bar_name: 'Oud Bar', bar_email: 'oud@example.com', minutes_offset: 0 }
    );
    const bars = await listBars(sqliteDb, 'testroute');
    assert.equal(bars.length, 1);
    assert.equal(bars[0].locale, 'nl');
  });
});

// ---------------------------------------------------------------------------
// db.js — addBar / updateBar / replaceBars normalize + persist locale
// ---------------------------------------------------------------------------

describe('db.js — bar locale CRUD', () => {
  test('addBar defaults to "nl" when locale is omitted', async () => {
    const bar = await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'A', bar_email: 'a@example.com' });
    assert.equal(bar.locale, 'nl');
  });

  test('addBar stores "en" when explicitly given', async () => {
    const bar = await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'London Bar', bar_email: 'ldn@example.com', locale: 'en' });
    assert.equal(bar.locale, 'en');
  });

  test('addBar normalizes any non-"en" value (typo, garbage) to "nl"', async () => {
    const bar = await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'A', bar_email: 'a@example.com', locale: 'fr' });
    assert.equal(bar.locale, 'nl');
  });

  test('updateBar can flip an existing bar from "nl" to "en"', async () => {
    const bar = await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'A', bar_email: 'a@example.com' });
    assert.equal(bar.locale, 'nl');
    const updated = await updateBar(sqliteDb, bar.id, { locale: 'en' });
    assert.equal(updated.locale, 'en');
  });

  test('replaceBars threads locale per bar, defaulting "nl" when a bar omits it', async () => {
    const saved = await replaceBars(sqliteDb, 'testroute', [
      { bar_name: 'NL Bar', bar_email: 'nl@example.com', minutes_offset: 0 },
      { bar_name: 'EN Bar', bar_email: 'en@example.com', minutes_offset: 75, locale: 'en' },
    ]);
    assert.deepEqual(saved.map((b) => [b.bar_name, b.locale]), [['NL Bar', 'nl'], ['EN Bar', 'en']]);
  });
});

// ---------------------------------------------------------------------------
// admin_api.js — bars CRUD endpoints expose locale (owner dashboard)
// ---------------------------------------------------------------------------

function adminRequest(method, pathname, body) {
  return new Request(`https://api.example.com${pathname}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'wogo-admin' },
  });
}

describe('admin_api.js — bar locale round-trips through the HTTP handlers', () => {
  test('POST (add bar) accepts and returns locale', async () => {
    const env = { DB: sqliteDb };
    const res = await handleAddBar(adminRequest('POST', '/admin/api/routes/testroute/bars', {
      ord: 1, bar_name: 'London Bar', bar_email: 'ldn@example.com', locale: 'en',
    }), env, { id: 'testroute' });
    assert.equal(res.status, 201);
    const { bar } = await res.json();
    assert.equal(bar.locale, 'en');
  });

  test('PATCH (update bar) can change locale alone', async () => {
    const created = await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'A', bar_email: 'a@example.com' });
    const env = { DB: sqliteDb };
    const res = await handleUpdateBar(adminRequest('PATCH', `/admin/api/bars/${created.id}`, { locale: 'en' }), env, { barId: created.id });
    const { bar } = await res.json();
    assert.equal(bar.locale, 'en');
  });

  test('PUT (replace bars) accepts a locale per bar in the saved list', async () => {
    const env = { DB: sqliteDb };
    const res = await handleReplaceBars(adminRequest('PUT', '/admin/api/routes/testroute/bars', {
      bars: [{ bar_name: 'EN Bar', bar_email: 'en@example.com', minutes_offset: 0, locale: 'en' }],
    }), env, { id: 'testroute' });
    assert.equal(res.status, 200);
    const { bars } = await res.json();
    assert.equal(bars[0].locale, 'en');
  });
});

// ---------------------------------------------------------------------------
// logic.js — computeBarArrivals threads locale through
// ---------------------------------------------------------------------------

describe('computeBarArrivals — locale (migrations/0022)', () => {
  const route = { id: 'testroute', name: 'Test Route', city: 'Testville' };
  const booking = { date: '2026-10-10', slot: '19:00', party: 2 };

  test('carries each bar row\'s own locale through to the arrival', () => {
    const routesBars = [
      { ord: 1, bar_name: 'NL Bar', bar_email: 'nl@example.com', minutes_offset: 0, locale: 'nl' },
      { ord: 2, bar_name: 'EN Bar', bar_email: 'en@example.com', minutes_offset: 75, locale: 'en' },
    ];
    const result = computeBarArrivals(route, routesBars, [], booking);
    assert.deepEqual(result.map((b) => b.locale), ['nl', 'en']);
  });

  test('defaults to "nl" when a bar row has no locale at all', () => {
    const routesBars = [{ ord: 1, bar_name: 'No Locale', bar_email: 'x@example.com', minutes_offset: 0 }];
    const result = computeBarArrivals(route, routesBars, [], booking);
    assert.equal(result[0].locale, 'nl');
  });

  test('an alternate_bars date-override payload (no DB column, no locale) also defaults to "nl"', () => {
    const overrides = [{
      action: 'alternate_bars', date: booking.date,
      payload: JSON.stringify([{ bar_name: 'Alt Bar', bar_email: 'alt@example.com', minutes_offset: 0 }]),
    }];
    const result = computeBarArrivals(route, [], overrides, booking);
    assert.equal(result[0].locale, 'nl');
  });
});

// ---------------------------------------------------------------------------
// emails.js — NL render (owner's exact spec wording), EN unchanged, default
// ---------------------------------------------------------------------------

const route = { id: 'rotterdam-witte-de-with', name: 'Rotterdam Route 1', city: 'Rotterdam', currency: 'EUR' };
const booking = {
  id: 'b_1', date: '2026-10-10', slot: '19:00', party: 2,
  name: 'Anna de Vries', email: 'anna@example.com', phone: '+31611111111', notes: null,
};

describe('bars ALWAYS get English, whatever bar.locale says (owner decision 14 Nov 2026)', () => {
  const nlBar = { bar_name: 'De Botanie', bar_email: 'botanie@example.com', arrival_time: '19:00', locale: 'nl' };
  const legacyBar = { bar_name: 'Legacy Bar', bar_email: 'legacy@example.com', arrival_time: '19:00' };

  test('new booking: a bar marked "nl" and a bar with no locale both get the English mail', () => {
    for (const bar of [nlBar, legacyBar]) {
      const { subject, html } = renderBarNotification(bar, { ...booking, notes: 'Nut allergy' }, route);
      assert.equal(subject, 'WOGO reservation · 19:00 · 2 guests · 2026-10-10');
      assert.ok(html.includes(`Hi ${bar.bar_name},`));
      assert.ok(html.includes('Arrival time'));
      assert.ok(!html.includes('Aankomsttijd') && !html.includes('Hoi '), 'no Dutch copy');
    }
  });

  test('reschedule and cancellation are English for an "nl" bar too', () => {
    const moved = renderBarReschedule(nlBar, { ...booking, date: '2026-10-08', slot: '18:00' }, route, {});
    assert.ok(moved.subject.startsWith('WOGO reservation MOVED'));
    assert.ok(moved.html.includes('New arrival time'));
    const cancelled = renderBarCancellation(nlBar, booking, route);
    assert.equal(cancelled.subject, 'WOGO reservation CANCELLED · 2026-10-10 19:00 · 2 guests');
    assert.ok(cancelled.html.includes('Reservation released'));
  });
});

describe('renderBarNotification — EN unchanged', () => {
  const bar = { bar_name: "Let's Meat", bar_email: 'letsmeat@example.com', arrival_time: '19:00', locale: 'en' };

  test('subject keeps the raw ISO date, exactly as before 0022', () => {
    const { subject } = renderBarNotification(bar, booking, route);
    assert.equal(subject, "WOGO reservation · 19:00 · 2 guests · 2026-10-10");
  });

  test('English copy untouched', () => {
    const { html } = renderBarNotification(bar, booking, route);
    assert.ok(html.includes("Hi Let&#39;s Meat,"));
    assert.ok(html.includes('Arrival time'));
    assert.ok(html.includes('A WOGO Cocktail Walk group is on the way to you.'));
  });
});

describe('renderBarReschedule — EN unchanged', () => {
  const bar = { bar_name: 'Bar A', bar_email: 'bara@example.com', arrival_time: '18:00', locale: 'en' };
  const rescheduledBooking = { ...booking, date: '2026-10-08', slot: '18:00' };

  test('subject + copy exactly as before 0022', () => {
    const { subject, html } = renderBarReschedule(bar, rescheduledBooking, route, {});
    assert.equal(subject, 'WOGO reservation MOVED · now 18:00 · 2026-10-08 · 2 guests');
    assert.ok(html.includes('New arrival time'));
    assert.ok(html.includes('This WOGO reservation has'));
  });
});

describe('renderBarCancellation — EN unchanged', () => {
  const bar = { bar_name: 'Bar A', bar_email: 'bara@example.com', arrival_time: '19:00', locale: 'en' };

  test('subject + copy exactly as before 0022', () => {
    const { subject, html } = renderBarCancellation(bar, booking, route);
    assert.equal(subject, 'WOGO reservation CANCELLED · 2026-10-10 19:00 · 2 guests');
    assert.ok(html.includes('Reservation released'));
    assert.ok(html.includes('This WOGO reservation has been'));
  });
});

// ---------------------------------------------------------------------------
// webhook.js — end to end: each bar gets mail in ITS OWN language
// ---------------------------------------------------------------------------

describe('webhook.js — notifyBars/Reschedule/Cancellation send every bar English', () => {
  test('notifyBars: an NL bar and an EN bar on the same route both get English', async () => {
    await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'NL Bar', bar_email: 'nl@example.com', minutes_offset: 0, locale: 'nl' });
    await addBar(sqliteDb, 'testroute', { ord: 2, bar_name: 'EN Bar', bar_email: 'en@example.com', minutes_offset: 75, locale: 'en' });

    const route_ = { id: 'testroute', name: 'Test Route', city: 'Testville' };
    const env = { DB: sqliteDb };
    const sent = [];
    const booking_ = { route_id: 'testroute', date: '2026-10-10', slot: '19:00', name: 'Anna', email: 'anna@example.com', party: 2 };

    await notifyBars(env, booking_, route_, { database: db, sendTransactional: async (env2, msg) => { sent.push(msg); } });

    const nlMail = sent.find((m) => m.to === 'nl@example.com');
    const enMail = sent.find((m) => m.to === 'en@example.com');
    assert.ok(nlMail.subject.startsWith('WOGO reservation'), 'NL bar gets an English subject too');
    assert.ok(enMail.subject.startsWith('WOGO reservation'), 'EN bar gets an English subject');
    assert.ok(nlMail.htmlContent.includes('Hi NL Bar,'));
    assert.ok(enMail.htmlContent.includes('Hi EN Bar,'));
  });

  test('notifyBarsReschedule sends English to an NL bar', async () => {
    await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'NL Bar', bar_email: 'nl@example.com', minutes_offset: 0, locale: 'nl' });
    const route_ = { id: 'testroute', name: 'Test Route', city: 'Testville' };
    const env = { DB: sqliteDb };
    const sent = [];
    const newBooking = { route_id: 'testroute', date: '2026-10-11', slot: '19:00', name: 'Anna', email: 'anna@example.com', party: 2 };

    await notifyBarsReschedule(env, newBooking, route_, {
      previous: { date: '2026-10-10', slot: '19:00' },
      database: db,
      sendTransactional: async (env2, msg) => { sent.push(msg); },
    });

    assert.equal(sent.length, 1);
    assert.ok(sent[0].subject.startsWith('WOGO reservation MOVED'));
  });

  test('notifyBarsCancellation sends English', async () => {
    await addBar(sqliteDb, 'testroute', { ord: 1, bar_name: 'EN Bar', bar_email: 'en@example.com', minutes_offset: 0, locale: 'en' });
    const route_ = { id: 'testroute', name: 'Test Route', city: 'Testville' };
    const env = { DB: sqliteDb };
    const sent = [];
    const booking_ = { route_id: 'testroute', date: '2026-10-10', slot: '19:00', name: 'Anna', email: 'anna@example.com', party: 2 };

    await notifyBarsCancellation(env, booking_, route_, { database: db, sendTransactional: async (env2, msg) => { sent.push(msg); } });

    assert.equal(sent.length, 1);
    assert.ok(sent[0].subject.startsWith('WOGO reservation CANCELLED'));
  });
});

describe('temporary "new email format" note on bar booking mails', () => {
  const bar = { bar_name: 'Bar X', bar_email: 'x@example.com', arrival_time: '18:00' };
  const booking = { id: 'b1', name: 'G', email: 'g@example.com', party: 2, date: '2026-11-28', slot: '17:00' };
  const route = { id: 'r', name: 'Route', city: 'Rotterdam' };
  test('shown when opts.formatNotice is set, absent otherwise', async () => {
    const { renderBarNotification } = await import('../src/emails.js');
    assert.match(renderBarNotification(bar, booking, route, { formatNotice: true }).html, /new email format/);
    assert.doesNotMatch(renderBarNotification(bar, booking, route, {}).html, /new email format/);
  });
  test('notifyBars adds it for a route\'s first 5 bookings only', async () => {
    const { notifyBars } = await import('../src/webhook.js');
    const run = async (n) => {
      const sent = [];
      await notifyBars({ DB: {} }, booking, route, {
        database: {
          listBarsForDate: async () => [], listOverridesForDate: async () => [],
          countConfirmedBookingsForRouteSince: async () => n,
          enqueueFailedEmail: async () => {},
        },
        computeBarArrivals: () => [bar],
        sendTransactional: async (env, msg) => { sent.push(msg); },
      });
      return sent[0].htmlContent;
    };
    assert.match(await run(5), /new email format/);
    assert.doesNotMatch(await run(6), /new email format/);
  });
});

describe('Rotterdam Premium: Elvy-Bartendy-Ayla map on NYB-closed dates and from 1 Jan 2027', () => {
  test('date-specific map wins; other dates keep the normal map', async () => {
    const { resolveMapUrl } = await import('../src/emails.js');
    const route = { id: 'rotterdam-premium-gin', map_url: 'https://x/normal-en.pdf', map_url_nl: 'https://x/normal-nl.pdf' };
    assert.equal(resolveMapUrl(route, 'en', '2026-12-12'), 'https://x/normal-en.pdf');
    assert.match(resolveMapUrl(route, 'en', '2026-12-17'), /rotterdam-premium-bartendy-en\.pdf$/);
    assert.match(resolveMapUrl(route, 'nl', '2027-01-08'), /rotterdam-premium-bartendy-nl\.pdf$/);
    assert.equal(resolveMapUrl({ ...route, id: 'other' }, 'nl', '2027-01-08'), 'https://x/normal-nl.pdf');
  });
});

describe('a bar with two email addresses', () => {
  test('sendTransactional sends one mail to both', async () => {
    const { sendTransactional } = await import('../src/brevo.js');
    const realFetch = global.fetch; let body = null;
    global.fetch = async (url, opts) => { body = JSON.parse(opts.body); return new Response(JSON.stringify({ messageId: 'x' }), { status: 201 }); };
    try {
      await sendTransactional({ BREVO_API_KEY: 'k' }, { to: 'a@example.com, b@example.com', subject: 's', htmlContent: '<p>x</p>' });
    } finally { global.fetch = realFetch; }
    assert.deepEqual(body.to, [{ email: 'a@example.com' }, { email: 'b@example.com' }]);
  });
});

describe('POST /admin/login/resolve (pasted tracking link from the login mail)', () => {
  const mk = (url) => new Request('https://api.example.com/admin/login/resolve', {
    method: 'POST', body: JSON.stringify({ url }), headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.9.9' },
  });
  const env = { DB: { prepare: () => ({ bind: () => ({ run: async () => ({ meta: {} }), first: async () => ({ n: 1 }), all: async () => ({ results: [] }) }) }) } };
  test('follows the mail provider redirect and returns only our own token', async () => {
    const { handleLoginLinkResolve } = await import('../src/admin_api.js');
    const realFetch = global.fetch; const seen = [];
    global.fetch = async (u, o) => { seen.push([u, o && o.redirect]); return new Response(null, { status: 302, headers: { Location: 'https://api.example.com/admin/login/magic?token=' + 'a'.repeat(64) } }); };
    try {
      const res = await handleLoginLinkResolve(mk('https://bbhfibad.r.bh.d.sendibt3.com/tr/cl/abc'), env);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).token, 'a'.repeat(64));
      assert.deepEqual(seen, [['https://bbhfibad.r.bh.d.sendibt3.com/tr/cl/abc', 'manual']]);
    } finally { global.fetch = realFetch; }
  });
  test('refuses other hosts without fetching them, and redirects that land elsewhere', async () => {
    const { handleLoginLinkResolve } = await import('../src/admin_api.js');
    const realFetch = global.fetch; let n = 0;
    global.fetch = async () => { n += 1; return new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/admin/login/magic?token=' + 'a'.repeat(64) } }); };
    try {
      assert.equal((await handleLoginLinkResolve(mk('https://evil.example.com/x'), env)).status, 400);
      assert.equal(n, 0);
      assert.equal((await handleLoginLinkResolve(mk('https://x.sendibt3.com/tr/cl/abc'), env)).status, 400);
    } finally { global.fetch = realFetch; }
  });
});
