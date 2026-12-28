import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { createTossOrderMockSession } from '@hth/broker/testing';
import type { createOrderAttemptTestStore } from '@hth/database/testing';

type Store = ReturnType<typeof createOrderAttemptTestStore>;
type Session = ReturnType<typeof createTossOrderMockSession>;
type Snapshot = Awaited<ReturnType<Store['read']>>;
const account = { reference: '42', type: 'BROKERAGE' } as const;

export type AccountBlocker = 'EXTERNAL_ORDER' | 'ACCOUNT_ACTIVITY_UNVERIFIED' | 'BUYING_POWER_INSUFFICIENT';

async function inspectActivity(
  broker: Session['readonly'],
  snapshot: Snapshot,
  intentId: string,
  maxOrderAmount: string,
  now: () => number,
): Promise<AccountBlocker | undefined> {
  const opened = snapshot.journal.findLast(({ data }) => data.kind === 'open');
  const request = snapshot.state.intents.find(({ intent }) => intent.intentId === intentId)?.intent.request;
  const reservation = snapshot.state.resources?.reservation;
  const start = now();
  const openedAt = Date.parse(opened?.at ?? '');
  if (!opened || !request || reservation?.intentId !== intentId || openedAt > start)
    return 'ACCOUNT_ACTIVITY_UNVERIFIED';

  const open = await broker.getOrders(account, { group: 'OPEN' });
  if (open.orders.length) return 'EXTERNAL_ORDER';
  const currency = request.instrument.market === 'KR' ? 'KRW' : 'USD';
  const cash = request.side === 'BUY' ? await broker.getBuyingPower(account, currency) : undefined;
  // The creation-date filter uses KST even for US orders. Keep the exact opening time for ties.
  const from = new Date(openedAt + 9 * 3600000).toISOString().slice(0, 10);
  const closed = await broker.getOrders(account, { group: 'CLOSED', from, limit: 100 });
  const end = now();
  if (closed.hasNext || end < start || end - start > 30_000 || closed.orders.some((o) => Date.parse(o.orderedAt) > end))
    return 'ACCOUNT_ACTIVITY_UNVERIFIED';
  if (closed.orders.some((o) => Date.parse(o.orderedAt) >= openedAt)) return 'EXTERNAL_ORDER';
  if (cash && new Decimal(reservation.cashRemaining).gt(Decimal.min(maxOrderAmount, cash.amount)))
    return 'BUYING_POWER_INSUFFICIENT';
}

export async function guardMockAccount(
  store: Store,
  session: Session,
  accountId: string,
  intentId: string,
  maxOrderAmount: string,
  now: () => number,
) {
  if (session.mode !== 'mock' || session.executionEnabled !== false) throw new Error('ORDER_ATTEMPT_MOCK_REQUIRED');
  const snapshot = await store.read(accountId);
  if (snapshot.state.paused) return 'STOPPED' as const;
  let blocker: AccountBlocker | undefined;
  try {
    blocker = await inspectActivity(session.readonly, snapshot, intentId, maxOrderAmount, now);
  } catch {
    blocker = 'ACCOUNT_ACTIVITY_UNVERIFIED';
  }
  if (blocker) {
    const current = await store.read(accountId);
    if (!current.state.paused) {
      await store.record(accountId, {
        operationId: randomUUID(),
        expectedVersion: current.version,
        expectedStateHash: current.stateHash,
        data: { kind: 'pause' },
      });
    }
  }
  return blocker;
}
