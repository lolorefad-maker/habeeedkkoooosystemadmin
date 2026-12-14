import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bills, businessDays, events, payments } from '../src/db/schema';
import { newId } from '../src/lib/ids';
import { fixDec2026Days } from '../src/services/fixDec2026';
import { createHarness, type Json } from './harness';

/**
 * Replays what happened on the live shop on 9–12 Dec 2026 (a fake "11th" day opened early, so
 * Wednesday was closed as the 11th and Thursday was booked to the 9th), then checks the repair.
 */
let h: Awaited<ReturnType<typeof createHarness>>;
const at = (iso: string) => {
  const d = Date.parse(iso) - h.now();
  h.advance(d / 60_000);
};
const setDay = (day: string, status: 'open' | 'closed', extra: Record<string, unknown> = {}) =>
  h.ctx.db.update(businessDays).set({ status, ...extra }).where(and(eq(businessDays.branchId, h.branchId), eq(businessDays.day, day)));
const days = async () => (await h.api('GET', '/api/days', undefined, h.tokens.owner)).json as Json[];
const report = async (day: string) => (await h.api('GET', `/api/reports/day?day=${day}`, undefined, h.tokens.owner)).json;

async function playAndPay(stationName: string, minutes: number) {
  const floor = await h.floor();
  const st = floor.stations.find((s: Json) => s.name === stationName);
  const s = await h.api('POST', '/api/sessions', { stationId: st.id, mode: 'single', kind: 'open' }, h.tokens.cashier);
  h.advance(minutes);
  const due = (await h.api('GET', `/api/sessions/${s.json.id}/bill`, undefined, h.tokens.cashier)).json.totals.due as number;
  const paid = await h.api('POST', `/api/sessions/${s.json.id}/checkout`, { payments: [{ method: 'cash', amount: due }] }, h.tokens.cashier);
  expect(paid.status).toBe(200);
  return due;
}
async function closeShift() {
  const expected = (await h.floor()).shift.expectedCash;
  expect((await h.api('POST', '/api/shifts/close', { countedCash: expected }, h.tokens.cashier)).status).toBe(200);
}

async function addFakePaperBill(total: number, key: string) {
  const id = newId();
  await h.ctx.db.insert(bills).values({
    id, branchId: h.branchId, number: 9000 + total % 1000, businessDay: '2026-12-11', sessionId: null, shiftId: null,
    timeCharge: total, itemsTotal: 0, discountAmount: 0, discountReason: null, rounding: 0, total, paid: total, status: 'paid',
    breakdown: { stationName: 'جهاز 1', manual: true, paperSeedKey: key, items: [], time: { playedMs: 0, billableMs: 0, total, lines: [] } },
    createdBy: null, approvedBy: null,
  });
  await h.ctx.db.insert(payments).values({
    id: newId(), branchId: h.branchId, businessDay: '2026-12-11', shiftId: null, billId: id, sessionId: null,
    reservationId: null, method: 'cash', kind: 'payment', amount: total, note: null, createdBy: null, approvedBy: null,
  });
}

let wed = 0;
let thu = 0;
let fri = 0;

beforeAll(async () => {
  h = await createHarness('2026-12-09T06:13:00Z'); // Wed 09:13 Amman
  await h.api('GET', '/api/floor', undefined, h.tokens.cashier); // opens 9 Dec

  // The start-up bug: the 11th is created open with four paper bills.
  await h.ctx.db.insert(businessDays).values({ id: newId(), branchId: h.branchId, day: '2026-12-11', status: 'open', openedAt: new Date('2026-12-11T03:00:00Z') });
  await addFakePaperBill(8350, 'day11-ps1-4h20m-8350');
  await addFakePaperBill(10250, 'day11-vip1-5h10m-10250');

  // Wednesday: the old unordered pick booked it to the 11th (here forced by hiding the 9th).
  await setDay('2026-12-09', 'closed');
  at('2026-12-09T11:57:00Z');
  await h.api('POST', '/api/shifts/open', { openingFloat: 1000 }, h.tokens.cashier);
  wed += await playAndPay('PS-01', 90);
  wed += await playAndPay('PS-02', 45);
  at('2026-12-10T00:58:38Z');
  await closeShift(); // closes "the 11th", opens the 12th
  await setDay('2026-12-09', 'open', { closedAt: null });

  // Thursday: booked to the 9th (still open).
  at('2026-12-10T09:35:59Z');
  await h.api('POST', '/api/shifts/open', { openingFloat: 1000 }, h.tokens.cashier);
  thu += await playAndPay('PS-03', 120);
  thu += await playAndPay('PS-01', 60);
  thu += await playAndPay('PS-02', 30);
  at('2026-12-11T05:31:12Z');
  await closeShift(); // closes the 9th
}, 120_000);

afterAll(async () => {
  await h?.close();
});

describe('repair of 9–12 Dec 2026', () => {
  it('the fixed day-close no longer reopens a closed day', async () => {
    expect((await days()).find((d) => d.day === '2026-12-11')?.status).toBe('closed');
  });

  it('puts Wednesday, Thursday and Friday back on their own days and voids the fake bills', async () => {
    // Replay the old behaviour for Friday: the 11th was reopened and took Friday's money.
    await setDay('2026-12-11', 'open', { closedAt: null, report: null });
    at('2026-12-11T15:24:55Z');
    await h.api('POST', '/api/shifts/open', { openingFloat: 1000 }, h.tokens.cashier);
    fri += await playAndPay('PS-04', 75);
    at('2026-12-12T02:36:07Z');
    await closeShift();

    expect((await report('2026-12-09')).payments.net).toBe(thu); // the damage
    expect((await report('2026-12-11')).payments.net).toBe(wed + fri + 8350 + 10250);

    await fixDec2026Days(h.ctx);

    const list = await days();
    expect(list.filter((d) => d.day >= '2026-12-09' && d.day <= '2026-12-11').map((d) => [d.day, d.status])).toEqual([
      ['2026-12-09', 'closed'],
      ['2026-12-10', 'closed'],
      ['2026-12-11', 'closed'],
    ]);
    const r09 = await report('2026-12-09');
    const r10 = await report('2026-12-10');
    const r11 = await report('2026-12-11');
    expect(r09.payments.net).toBe(wed);
    expect(r10.payments.net).toBe(thu);
    expect(r11.payments.net).toBe(fri);
    expect(r09.revenue.bills).toBe(2);
    expect(r10.revenue.bills).toBe(3);
    expect(r11.revenue.bills).toBe(1);
    expect(r09.shifts).toHaveLength(1);
    expect(r10.shifts).toHaveLength(1);

    const marks = await h.ctx.db.select().from(events).where(eq(events.type, 'system.fix_dec2026_days_v1'));
    expect(marks).toHaveLength(1);

    // Runs once: a second start changes nothing.
    await fixDec2026Days(h.ctx);
    expect((await report('2026-12-10')).payments.net).toBe(thu);
    expect(await h.ctx.db.select().from(events).where(eq(events.type, 'system.fix_dec2026_days_v1'))).toHaveLength(1);
  });

  it('a manual entry for a day that has not started is refused', async () => {
    const res = await h.api('POST', '/api/ledger/manual-entry', { day: '2026-12-25', stationName: 'PS-01', durationMinutes: 60, total: 1500 }, h.tokens.owner);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await days()).some((d) => d.day === '2026-12-25')).toBe(false);
  });
});

describe('a shop without the damage', () => {
  it('is left untouched', async () => {
    const g = await createHarness('2026-12-09T08:00:00Z');
    try {
      await g.api('GET', '/api/floor', undefined, g.tokens.cashier);
      await fixDec2026Days(g.ctx);
      expect(await g.ctx.db.select().from(events).where(eq(events.type, 'system.fix_dec2026_days_v1'))).toHaveLength(0);
    } finally {
      await g.close();
    }
  }, 60_000);
});
