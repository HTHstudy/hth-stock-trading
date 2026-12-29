import { inspectSale, matchesBookedOrders } from './order-buying-power-review.js';
import { randomUUID } from 'node:crypto';
import { contentHash } from '@hth/database';
import { buildManualOpening } from './order-opening-review.js';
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
  const opened = snapshot.state.previousRound
    ? snapshot.journal.find(({ data }) => data.kind === 'open' && data.buyingPower)
    : snapshot.journal.findLast(({ data }) => data.kind === 'open');
  const request = snapshot.state.intents.find(({ intent }) => intent.intentId === intentId)?.intent.request;
  const reservation = snapshot.state.resources?.reservation ?? snapshot.state.buyingPowerReservation;
  const start = now();
  const evidence = opened?.data.kind === 'open' ? opened.data.buyingPower : undefined;
  const openedAt = Date.parse(evidence?.observedAt ?? opened?.at ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(openedAt)) return 'ACCOUNT_ACTIVITY_UNVERIFIED';
  if (!opened || !request || reservation?.intentId !== intentId || openedAt > start)
    return 'ACCOUNT_ACTIVITY_UNVERIFIED';

  if (evidence) {
    const holdings = buildManualOpening(await broker.getHoldings(account));
    if (!holdings || contentHash(holdings) !== evidence.holdingsHash) return 'ACCOUNT_ACTIVITY_UNVERIFIED';
  }
  const open = await broker.getOrders(account, { group: 'OPEN' });
  if (open.orders.length) return 'EXTERNAL_ORDER';
  const currency = request.instrument.market === 'KR' ? 'KRW' : 'USD';
  const cash = request.side === 'BUY' ? await broker.getBuyingPower(account, currency) : undefined;
  // The creation-date filter uses KST even for US orders. Keep the exact opening time for ties.
  const from = new Date(openedAt + 9 * 3600000).toISOString().slice(0, 10);
  const closed = await broker.getOrders(account, { group: 'CLOSED', from, limit: 100 });
  const end = now();
  if (
    closed.hasNext ||
    !Number.isFinite(end) ||
    end < start ||
    end - start > 30_000 ||
    closed.orders.some((o) => Date.parse(o.orderedAt) > end)
  )
    return 'ACCOUNT_ACTIVITY_UNVERIFIED';
  const recent = closed.orders.filter((o) => Date.parse(o.orderedAt) >= openedAt);
  if (!matchesBookedOrders(snapshot, recent, snapshot.state.previousRound ? 2 : 0)) return 'EXTERNAL_ORDER';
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
    if (snapshot.state.sale?.intentId === intentId) {
      const review = await inspectSale(store, session, snapshot, intentId);
      if (review.status !== 'matched') blocker = 'ACCOUNT_ACTIVITY_UNVERIFIED';
    } else {
      blocker = await inspectActivity(session.readonly, snapshot, intentId, maxOrderAmount, now);
    }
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

/** Explicit first-buy opening or resumption. A failed review leaves the account paused. */
export async function openMockBuyingPowerAccount(store: Store, session: Session, accountId: string, ownerId: string) {
  const snapshot = await store.read(accountId);
  const reservation = snapshot.state.buyingPowerReservation;
  const intent = snapshot.state.intents.find((item) => item.intent.intentId === reservation?.intentId)?.intent;
  if (
    session.mode !== 'mock' ||
    session.executionEnabled !== false ||
    snapshot.context.source !== 'mock-buying-power-v1' ||
    !snapshot.state.paused ||
    snapshot.state.attempts.length !== (snapshot.state.previousRound ? 2 : 0) ||
    !reservation ||
    !intent
  )
    throw new Error('ORDER_ATTEMPT_OPEN_BLOCKED');

  const broker = session.readonly;
  const started = Date.now();
  const before = buildManualOpening(await broker.getHoldings(account));
  const open = await broker.getOrders(account, { group: 'OPEN' });
  const cash = await broker.getBuyingPower(account, intent.request.instrument.market === 'KR' ? 'KRW' : 'USD');
  const after = buildManualOpening(await broker.getHoldings(account));
  const end = Date.now();
  if (
    !before ||
    !after ||
    contentHash(before) !== contentHash(after) ||
    open.orders.length ||
    end < started ||
    end - started > 30_000 ||
    new Decimal(cash.amount).lt(reservation.cashRemaining)
  )
    throw new Error('ORDER_ATTEMPT_OPEN_BLOCKED');
  return store.record(accountId, {
    operationId: randomUUID(),
    expectedVersion: snapshot.version,
    expectedStateHash: snapshot.stateHash,
    data: {
      kind: 'open',
      ownerId,
      buyingPower: {
        observedAt: new Date(started).toISOString(),
        amount: cash.amount,
        holdingsHash: contentHash(after),
      },
    },
  });
}
