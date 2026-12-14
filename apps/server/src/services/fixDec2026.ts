import { and, eq, inArray } from 'drizzle-orm';
import type { AppContext } from '../context';
import type { Tx } from '../db';
import { bills, branches, businessDays, cashWithdrawals, dayCarries, events, payments, rewards, shifts, stockMovements } from '../db/schema';
import { newId } from '../lib/ids';
import { getBranch } from './common';
import { buildDayReport } from './days';

const MARK = 'system.fix_dec2026_days_v1';
const WED = '2026-12-09';
const THU = '2026-12-10';
const FRI = '2026-12-11';
const SAT = '2026-12-12';
const REASON = 'فواتير ورقية وهمية أضافها السيستم تلقائياً ليوم 11 من كل شهر (خلل) — ليست مبيعات حقيقية';

/**
 * One-time repair of 9–12 Dec 2026 (runs at start-up, only where the damage is found, once).
 *
 * What happened: a start-up routine re-added November's four paper bills to "the 11th" of the
 * current month, which opened 11 Dec as a second open day on 9 Dec. Closing Wednesday's shift then
 * closed 11 Dec instead of 9 Dec, so Wednesday's money sat on 11 Dec, the whole of Thursday was
 * booked to 9 Dec, and 10 Dec never existed in the ledger.
 *
 * The repair, using the real shift times kept in the database:
 *   - Wednesday's shift and everything paid in it  → 9 Dec
 *   - Thursday's shift and everything paid in it   → 10 Dec (the day is created, closed as it was)
 *   - Friday stays on 11 Dec; the four fake paper bills there are voided (refund rows, nothing deleted)
 *   - the three days' saved reports are rebuilt.
 */
export async function fixDec2026Days(ctx: AppContext) {
  const all = await ctx.db.select({ id: branches.id }).from(branches);
  for (const b of all) {
    const [done] = await ctx.db.select({ id: events.id }).from(events).where(and(eq(events.branchId, b.id), eq(events.type, MARK)));
    if (done) continue;
    const result = await ctx.db.transaction((tx) => repairBranch(tx, ctx, b.id));
    if (result) console.log(`[fix-dec2026] branch ${b.id}:`, JSON.stringify(result));
  }
}

const dayOf = async (tx: Tx, branchId: string, day: string) =>
  (await tx.select().from(businessDays).where(and(eq(businessDays.branchId, branchId), eq(businessDays.day, day))))[0];

export async function repairBranch(tx: Tx, ctx: AppContext, branchId: string) {
  const now = ctx.clock.now();
  const [d09, d10, d11, d12] = await Promise.all([WED, THU, FRI, SAT].map((d) => dayOf(tx, branchId, d)));
  // The damage's exact fingerprint; anything else is left alone.
  if (!d09 || d10 || !d11 || !d12) return null;
  if (d09.status !== 'closed' || !d09.closedAt || d12.openedAt >= d09.closedAt) return null;

  const wStart = d09.openedAt.getTime();
  const wEnd = d12.openedAt.getTime(); // the moment Wednesday's shift was closed
  const tEnd = d09.closedAt.getTime(); // the moment Thursday's shift was closed
  const both = [WED, FRI];

  const fake = (
    await tx.select().from(bills).where(and(eq(bills.branchId, branchId), eq(bills.businessDay, FRI), eq(bills.status, 'paid')))
  ).filter((r) => String((r.breakdown as { paperSeedKey?: string }).paperSeedKey ?? '').startsWith('day11-'));
  const fakeIds = new Set(fake.map((r) => r.id));

  const shiftRows = await tx.select().from(shifts).where(and(eq(shifts.branchId, branchId), inArray(shifts.businessDay, both)));
  const wedShifts = shiftRows.filter((s) => s.openedAt.getTime() >= wStart && s.openedAt.getTime() < wEnd);
  const thuShifts = shiftRows.filter((s) => s.openedAt.getTime() >= wEnd && s.openedAt.getTime() < tEnd);
  const wedIds = new Set(wedShifts.map((s) => s.id));
  const thuIds = new Set(thuShifts.map((s) => s.id));

  /** Where a row belongs: by its drawer shift when it has one, otherwise by when it was written. */
  const target = (shiftId: string | null, createdAt: Date): string | null => {
    if (shiftId && wedIds.has(shiftId)) return WED;
    if (shiftId && thuIds.has(shiftId)) return THU;
    if (shiftId) return null;
    const t = createdAt.getTime();
    if (t >= wStart && t < wEnd) return WED;
    if (t >= wEnd && t < tEnd) return THU;
    return null;
  };

  const moved: Record<string, number> = {};
  const move = async <T extends { id: string }>(
    name: string,
    rows: T[],
    current: (r: T) => string,
    place: (r: T) => string | null,
    apply: (ids: string[], day: string) => Promise<unknown>,
  ) => {
    const byDay = new Map<string, string[]>();
    for (const r of rows) {
      const to = place(r);
      if (!to || to === current(r)) continue;
      byDay.set(to, [...(byDay.get(to) ?? []), r.id]);
    }
    for (const [day, ids] of byDay) {
      await apply(ids, day);
      moved[`${name}→${day}`] = ids.length;
    }
  };

  await move('shifts', shiftRows, (r) => r.businessDay, (r) => (wedIds.has(r.id) ? WED : thuIds.has(r.id) ? THU : null), (ids, day) =>
    tx.update(shifts).set({ businessDay: day }).where(inArray(shifts.id, ids)),
  );
  const billRows = (await tx.select().from(bills).where(and(eq(bills.branchId, branchId), inArray(bills.businessDay, both)))).filter((r) => !fakeIds.has(r.id));
  await move('bills', billRows, (r) => r.businessDay, (r) => target(r.shiftId, r.createdAt), (ids, day) =>
    tx.update(bills).set({ businessDay: day }).where(inArray(bills.id, ids)),
  );
  const payRows = (await tx.select().from(payments).where(and(eq(payments.branchId, branchId), inArray(payments.businessDay, both)))).filter(
    (r) => !r.billId || !fakeIds.has(r.billId),
  );
  await move('payments', payRows, (r) => r.businessDay, (r) => target(r.shiftId, r.createdAt), (ids, day) =>
    tx.update(payments).set({ businessDay: day }).where(inArray(payments.id, ids)),
  );
  const cwRows = await tx.select().from(cashWithdrawals).where(and(eq(cashWithdrawals.branchId, branchId), inArray(cashWithdrawals.businessDay, both)));
  await move('withdrawals', cwRows, (r) => r.businessDay, (r) => target(r.shiftId, r.createdAt), (ids, day) =>
    tx.update(cashWithdrawals).set({ businessDay: day }).where(inArray(cashWithdrawals.id, ids)),
  );
  const smRows = await tx.select().from(stockMovements).where(and(eq(stockMovements.branchId, branchId), inArray(stockMovements.businessDay, both)));
  await move('stock', smRows, (r) => r.businessDay, (r) => target(null, r.createdAt), (ids, day) =>
    tx.update(stockMovements).set({ businessDay: day }).where(inArray(stockMovements.id, ids)),
  );
  const dcRows = await tx.select().from(dayCarries).where(and(eq(dayCarries.branchId, branchId), inArray(dayCarries.businessDay, both)));
  await move('carries', dcRows, (r) => r.businessDay, (r) => target(null, r.createdAt), (ids, day) =>
    tx.update(dayCarries).set({ businessDay: day }).where(inArray(dayCarries.id, ids)),
  );
  const rwRows = await tx.select().from(rewards).where(and(eq(rewards.branchId, branchId), inArray(rewards.earnedDay, both)));
  await move('rewards', rwRows, (r) => r.earnedDay, (r) => target(null, r.createdAt), (ids, day) =>
    tx.update(rewards).set({ earnedDay: day }).where(inArray(rewards.id, ids)),
  );

  // The fake paper bills: voided like any deleted bill (a refund row for each payment).
  let fakeTotal = 0;
  for (const bill of fake) {
    fakeTotal += bill.total;
    await tx.update(bills).set({ status: 'void' }).where(eq(bills.id, bill.id));
    const rows = (await tx.select().from(payments).where(eq(payments.billId, bill.id))).filter((p) => p.amount !== 0 && p.kind === 'payment');
    if (rows.length) {
      await tx.insert(payments).values(
        rows.map((p) => ({
          id: newId(),
          branchId: p.branchId,
          businessDay: p.businessDay,
          shiftId: p.shiftId,
          billId: bill.id,
          sessionId: p.sessionId,
          method: p.method,
          kind: 'refund' as const,
          amount: -p.amount,
          note: 'fake paper bill (system bug) voided',
          createdBy: null,
          approvedBy: null,
        })),
      );
    }
    await tx.insert(events).values({
      id: newId(),
      branchId,
      type: 'bill.voided',
      entity: 'bill',
      entityId: bill.id,
      payload: { number: bill.number, total: bill.total, sessionId: null, system: true },
      reason: REASON,
      createdAt: new Date(now),
    });
  }

  // The days themselves, with the real open/close times.
  const wedCloser = wedShifts.find((s) => s.closedBy)?.closedBy ?? d09.closedBy;
  await tx.update(businessDays).set({ closedAt: new Date(wEnd), closedBy: wedCloser }).where(eq(businessDays.id, d09.id));
  await tx.insert(businessDays).values({
    id: newId(),
    branchId,
    day: THU,
    status: 'closed',
    openedAt: new Date(wEnd),
    closedAt: new Date(tEnd),
    closedBy: d09.closedBy,
    auto: false,
    archived: false,
  });
  await tx.update(businessDays).set({ openedAt: new Date(tEnd) }).where(eq(businessDays.id, d11.id));
  if (d11.closedAt) await tx.update(businessDays).set({ openedAt: d11.closedAt }).where(eq(businessDays.id, d12.id));

  const branch = await getBranch(tx, branchId);
  const totals: Record<string, number> = {};
  for (const day of [WED, THU, FRI]) {
    const row = await dayOf(tx, branchId, day);
    const report = await buildDayReport(tx, branch, day, now);
    await tx.update(businessDays).set({ report: report as unknown as Record<string, unknown> }).where(eq(businessDays.id, row!.id));
    totals[day] = report.payments.net;
  }

  const payload = { moved, fakeBills: fake.map((f) => f.number), fakeTotal, totals, wedShifts: wedShifts.length, thuShifts: thuShifts.length };
  await tx.insert(events).values({
    id: newId(),
    branchId,
    type: MARK,
    entity: 'system',
    payload,
    reason: 'إصلاح أيام 9–11 ديسمبر: يوم الخميس كان محسوباً على 9/12 بسبب يوم 11 الوهمي',
    createdAt: new Date(now),
  });
  return payload;
}
