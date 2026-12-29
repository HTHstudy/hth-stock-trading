import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contentHash } from '@hth/database';
import type { createOrderAttemptTestStore } from '@hth/database/testing';
import { createTossOrderMockSession } from '@hth/broker/testing';
import { durableOrderIntentSchema } from '@hth/contracts';
import type { OrderAttemptEventData } from '@hth/contracts';
import { firstRoundLoss } from '@hth/trading';
import type { StrategyDataInput } from '@hth/trading';
import { openMockBuyingPowerAccount } from './order-account-guard.js';
import {
  matchesBookedOrders,
  openMockSale,
  reviewMockBuyForSale,
  reviewMockRoundTrip,
} from './order-buying-power-review.js';
import { dispatchStopWatchedMockOrderOnce } from './order-attempt-mock.js';
import { mockOrderPreflightPolicySchema, orderQuoteIsFresh } from './order-attempt-preflight.js';
import { toOrderObservation } from './order-observation.js';
import { collectMockOrderRecoveryDetail } from './order-attempt-recovery.js';
import { mockSignalId, mockStrategySignal, sizeMockBuy } from './order-strategy-signal.js';

type Store = ReturnType<typeof createOrderAttemptTestStore>;
type Snapshot = Awaited<ReturnType<Store['read']>>;
type Session = ReturnType<typeof createTossOrderMockSession>;
const account = { reference: '42', type: 'BROKERAGE' } as const;
const policySchema = mockOrderPreflightPolicySchema.extend({
  strategyId: z.uuid(),
  strategyRevision: z.number().int().positive().max(2147483647),
  feeBuffer: z
    .string()
    .max(30)
    .regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/),
});
type Options = {
  store: Store;
  broker: Parameters<typeof createTossOrderMockSession>[0];
  policy: z.infer<typeof policySchema>;
  frames: AsyncIterable<StrategyDataInput>;
};

function command(snapshot: Snapshot, data: OrderAttemptEventData) {
  return { operationId: randomUUID(), expectedVersion: snapshot.version, expectedStateHash: snapshot.stateHash, data };
}

async function readAccountOrders(session: Session, from: string) {
  try {
    const open = await session.readonly.getOrders(account, { group: 'OPEN' });
    const closed = await session.readonly.getOrders(account, { group: 'CLOSED', from, limit: 100 });
    return { open, closed };
  } catch {
    return null;
  }
}

// A tick may record only the observed increment. Missing acknowledgements never trigger a new submission.
async function pollFill(store: Store, session: Session, snapshot: Snapshot) {
  const { accountId } = snapshot.context;
  const attempt = snapshot.state.attempts.at(-1)!;
  if (!snapshot.state.paused || attempt.result?.outcome !== 'acknowledged') return 'blocked';
  if (
    attempt.fills?.observations.at(-1)?.observation.state === 'filled' &&
    attempt.fills.appliedCount === attempt.fills.observations.length
  )
    return 'filled';
  const opening = snapshot.journal.find((event) => event.data.kind === 'open')?.data;
  if (opening?.kind !== 'open' || !opening.buyingPower) return 'blocked';
  const start = Date.parse(opening.buyingPower.observedAt);
  const from = new Date(start + 9 * 3600000).toISOString().slice(0, 10);
  const pages = await readAccountOrders(session, from);
  const detail = await collectMockOrderRecoveryDetail(store, session, {
    accountId,
    attemptId: attempt.attemptId,
    operationId: randomUUID(),
    expectedVersion: snapshot.version,
    expectedStateHash: snapshot.stateHash,
  });
  if (!pages || detail.event.data.kind !== 'recovery-detail' || detail.event.data.evidence.outcome !== 'observed')
    return 'blocked';
  const { open, closed } = pages;
  const known = snapshot.state.attempts.map((item) =>
    item.result?.outcome === 'acknowledged' ? item.result.reference : null,
  );
  const recent = [...open.orders, ...closed.orders.filter((item) => Date.parse(item.orderedAt) >= start)];
  const reference = attempt.result.reference;
  const changed =
    closed.hasNext ||
    (snapshot.state.previousRound &&
      !matchesBookedOrders(
        snapshot,
        recent.filter((item) => item.reference !== reference),
        snapshot.state.attempts.length - 1,
      )) ||
    recent.length !== known.length ||
    known.some((id) => recent.filter((order) => order.reference === id).length !== 1);
  const observation = detail.event.data.evidence.observation;
  const listed = recent.find((item) => item.reference === observation.orderReference);
  if (
    changed ||
    !listed ||
    contentHash(
      toOrderObservation(listed, { scope: snapshot.context.scopeHash, observedAt: observation.observedAt }),
    ) !== contentHash(observation) ||
    !['pending', 'partial', 'filled'].includes(observation.state)
  )
    return 'blocked';
  const observed = await store.record(
    accountId,
    command(detail.snapshot, { kind: 'observe-fill', attemptId: attempt.attemptId, observation }),
  );
  const fills = observed.snapshot.state.attempts.at(-1)!.fills!;
  if (fills.observations.at(-1)?.review) return 'blocked';
  await store.record(
    accountId,
    command(observed.snapshot, {
      kind: 'apply-fill',
      attemptId: attempt.attemptId,
      observationSequence: fills.observations.length,
    }),
  );
  return observation.state === 'filled' ? 'filled' : 'waiting';
}

async function submit(
  options: Options,
  snapshot: Snapshot,
  session: Session,
  signalId: string,
  owned: string,
  previous?: Extract<OrderAttemptEventData, { kind: 'resource-reserve' }>['previous'],
) {
  const { store, policy, broker } = options;
  const { accountId, instrument, currency, strategyId, strategyRevision, feeBuffer, ...limits } = policy;
  const [quote] = await session.readonly.getQuotes([instrument]);
  const now = Date.now();
  if (
    !quote?.timestamp ||
    quote.currency !== currency ||
    quote.instrument.symbol !== instrument.symbol ||
    quote.instrument.market !== instrument.market ||
    !orderQuoteIsFresh(
      { timestamp: quote.timestamp, observedAt: new Date(now).toISOString() },
      now,
      limits.maxQuoteAgeMs,
    )
  )
    return 'blocked';
  const buy = owned === '0';
  const size = buy
    ? sizeMockBuy(
        quote.price,
        (await session.readonly.getBuyingPower(account, currency)).amount,
        limits.maxOrderAmount,
        feeBuffer,
      )
    : null;
  if (buy && !size) return 'insufficient';
  const intent = durableOrderIntentSchema.parse({
    intentId: randomUUID(),
    signalId,
    strategyId,
    strategyRevision,
    request: {
      profile: 'limit-day-integer-v1',
      clientOrderId: randomUUID(),
      instrument,
      side: buy ? 'BUY' : 'SELL',
      quantity: size?.quantity ?? owned,
      limitPrice: quote.price,
    },
    expiresAt: new Date(now + 60_000).toISOString(),
    internalOpening: { quantity: '0', amount: '0', commission: '0', tax: '0' },
  });
  const recorded = await store.record(accountId, command(snapshot, { kind: 'intent', intent }));
  const ownerId = randomUUID();
  if (size)
    await store.record(
      accountId,
      command(recorded.snapshot, {
        kind: 'resource-reserve',
        intentId: intent.intentId,
        cashBudget: size.cashBudget,
        ...(previous ? { previous } : {}),
      }),
    );
  const opened = buy
    ? await openMockBuyingPowerAccount(store, session, accountId, ownerId)
    : await openMockSale(store, session, accountId, intent.intentId, ownerId);
  const result = await dispatchStopWatchedMockOrderOnce({
    store,
    broker,
    accountId,
    claim: command(opened.snapshot, {
      kind: 'attempt',
      intentId: intent.intentId,
      intentHash: contentHash(intent),
      attemptId: randomUUID(),
      ownerId,
      epoch: opened.snapshot.state.epoch,
    }),
    resultOperationId: randomUUID(),
    marketPreflight: { policy: { accountId, instrument, currency, ...limits } },
  });
  if (!result.snapshot.state.paused) await store.record(accountId, command(result.snapshot, { kind: 'pause' }));
  return result.snapshot.state.attempts.at(-1)?.result?.outcome === 'acknowledged' && result.mockWriterInvoked
    ? 'waiting'
    : 'blocked';
}

/** Finite synthetic rehearsal. A new invocation never takes over a previous run. */
export async function runMockStrategyRoundTrip(options: Options) {
  const policy = policySchema.parse(options.policy);
  const { store, broker } = options;
  const { accountId, instrument } = policy;
  const session = createTossOrderMockSession(broker);
  const initial = await store.read(accountId);
  if (
    initial.context.source !== 'mock-buying-power-v1' ||
    initial.version !== 0 ||
    policy.currency !== (instrument.market === 'KR' ? 'KRW' : 'USD')
  )
    return 'blocked';
  let lastBar = -Infinity;
  let ticks = 0;
  for await (const frame of options.frames) {
    if (++ticks > 60 || frame.instrument.market !== instrument.market || frame.instrument.symbol !== instrument.symbol)
      return 'blocked';
    let snapshot = await store.read(accountId);
    if (!snapshot.state.paused) return 'blocked';
    const repeat = initial.context.repeat;
    if (repeat && frame.calendar?.today.tradingDate !== repeat.tradingDate) return 'blocked';
    let previous: Extract<OrderAttemptEventData, { kind: 'resource-reserve' }>['previous'];
    let owned = '0';
    if (snapshot.state.attempts.length) {
      const phase = await pollFill(store, session, snapshot);
      if (phase === 'blocked') return phase;
      if (phase === 'waiting') continue;
      snapshot = await store.read(accountId);
      if (snapshot.state.sale) {
        const observedAt = new Date().toISOString();
        const review = await reviewMockRoundTrip(store, session, accountId);
        if (review.status !== 'matched') return 'blocked';
        if (!repeat || snapshot.state.previousRound) return 'completed';
        if (firstRoundLoss(snapshot.state).gte(repeat.maxDailyLoss)) return 'loss-limit';
        previous = {
          saleAttemptId: snapshot.state.attempts.at(-1)!.attemptId,
          observedAt,
          tradingDate: repeat.tradingDate,
        };
      } else {
        const review = await reviewMockBuyForSale(store, session, accountId);
        if (!review.quantity) return 'blocked';
        owned = review.quantity;
      }
    }
    const signal = mockStrategySignal(frame, owned);
    if (signal.action === 'BLOCKED' || Date.parse(signal.bar) < lastBar) return 'blocked';
    if (Date.parse(signal.bar) === lastBar) continue;
    lastBar = Date.parse(signal.bar);
    if (signal.action !== (owned === '0' ? 'BUY' : 'SELL')) continue;
    const result = await submit(
      { ...options, policy },
      snapshot,
      session,
      mockSignalId(accountId, policy.strategyId, signal.bar),
      owned,
      previous,
    );
    if (result !== 'waiting') return result;
  }
  return 'incomplete';
}
