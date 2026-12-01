// test/last_chance.test.js — third abandoned-checkout email with a personal
// one-time 10% code (1 Dec 2026).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { sendLastChanceSweep, makePersonalCode } from '../src/abandoned.js';
import { renderAbandonedLastChance } from '../src/emails.js';

const route = { id: 'delft', name: 'WOGO Cocktail Walk Delft', city: 'Delft', active: 1, price_cents: 2995, currency: 'EUR' };
function fakeDb(rows, { booked = false, claimed = new Set() } = {}) {
  const recorded = [];
  return {
    recorded,
    listAbandonedLastChanceCandidates: async () => rows,
    isReminderOptedOut: async () => false,
    hasConfirmedBookingSince: async () => booked,
    getRoute: async () => route,
    claimLastChanceForEmail: async (_db, h) => { if (claimed.has(h)) return false; claimed.add(h); return true; },
    recordLastChanceCode: async (_db, h, code, until) => recorded.push({ h, code, until }),
    recordFailedEmail: async () => {}, logEmail: async () => {},
  };
}
const row = (id, email) => ({ id, email, name: 'Anna Jansen', locale: 'nl', route_id: 'delft', date: '2026-12-20', slot: '18:00', party: 2, created_at: '2026-11-27 10:00:00' });

describe('last chance email', () => {
  test('off by default: nothing happens', async () => {
    const r = await sendLastChanceSweep({ DB: {}, ADMIN_SESSION_SECRET: 'test-secret' }, { database: fakeDb([row('b1', 'a@x.nl')]), lastChanceEnabled: false });
    assert.equal(r.enabled, false);
  });

  test('sends one personal 10% code, valid 5 days, once per email ever', async () => {
    const sent = []; const codes = [];
    const claimed = new Set();
    const deps = {
      database: fakeDb([row('b1', 'a@x.nl'), row('b0', 'A@x.nl')], { claimed }),
      lastChanceEnabled: true, today: '2026-12-01',
      createPromotionCode: async (_env, o) => { codes.push(o); return { code: o.code, id: 'promo_1' }; },
      sendTransactional: async (_env, m) => sent.push(m),
    };
    const r1 = await sendLastChanceSweep({ DB: {}, ADMIN_SESSION_SECRET: 'test-secret' }, deps);
    assert.equal(r1.sent, 1, 'two rows of the same guest = one email');
    assert.equal(codes[0].percentOff, 10);
    assert.match(codes[0].code, /^WOGO-[A-Z2-9]{6}$/);
    assert.equal(deps.database.recorded[0].until, '2026-12-06');
    assert.match(sent[0].subject, /10% korting/);
    assert.ok(sent[0].htmlContent.includes(codes[0].code));
    const r2 = await sendLastChanceSweep({ DB: {}, ADMIN_SESSION_SECRET: 'test-secret' }, { ...deps, database: fakeDb([row('b2', 'a@x.nl')], { claimed }) });
    assert.equal(r2.sent, 0, 'never a second code for the same email');
  });

  test('skips guests who booked since', async () => {
    let made = 0;
    const r = await sendLastChanceSweep({ DB: {}, ADMIN_SESSION_SECRET: 'test-secret' }, { database: fakeDb([row('b1', 'b@x.nl')], { booked: true }), lastChanceEnabled: true, createPromotionCode: async () => { made++; return { code: 'X' }; }, sendTransactional: async () => {} });
    assert.equal(r.sent, 0); assert.equal(made, 0);
  });

  test('code format and English render', () => {
    assert.equal(makePersonalCode(new Uint8Array([0, 1, 2, 3, 4, 5])), 'WOGO-ABCDEF');
    const m = renderAbandonedLastChance({ name: 'Tom Smith', locale: 'en' }, route, { code: 'WOGO-ABCDEF', percent: 10, validUntil: '2026-12-06' });
    assert.match(m.subject, /10% off/);
    assert.ok(m.html.includes('WOGO-ABCDEF') && m.html.includes('Delft'));
  });
});
