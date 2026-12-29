import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { currencySchema, historicalCalendarSchema, instantSchema } from '@hth/contracts';
import {
  marketTradingDate,
  validMarketDay,
  orderAttemptAcknowledgedReference,
  requireReconciledAttemptResources,
} from '@hth/trading';
import type { createOrderAttemptTestStore } from '@hth/database/testing';

import { brokerInstrumentRestriction } from './broker-instrument-restriction.js';
import type { ReadonlyBroker } from '@hth/broker';
import type { InstrumentId as OrderInstrumentId } from '@hth/contracts';
import type { createTossOrderMockSession } from '@hth/broker/testing';

type Store = ReturnType<typeof createOrderAttemptTestStore>;
const Money = Decimal.clone({ precision: 100 });
const uuid = z.uuid().transform((value) => value.toLowerCase());
const instrument = z.strictObject({
  market: z.enum(['KR', 'US']),
  symbol: z.string().regex(/^[A-Z0-9.-]{1,40}$/),
});
const positive = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .max(30)
  .refine((value) => /[1-9]/.test(value));
export const mockOrderPreflightPolicySchema = z.strictObject({
  accountId: uuid,
  instrument,
  currency: currencySchema,
  maxOrderAmount: positive,
  maxQuoteAgeMs: z.number().int().min(1).max(30_000),
});
const marketRequestSchema = z.strictObject({ intentId: uuid });
const quoteSchema = z.strictObject({
  instrument,
  observedAt: instantSchema,
  timestamp: instantSchema,
  price: positive,
});
const requestSchema = z.strictObject({
  intentId: uuid,
  quote: quoteSchema.extend({ source: z.literal('mock-quote-v1') }).nullable(),
});

type Blocker =
  | 'SNAPSHOT_CHANGED'
  | 'ACCOUNT_PROFILE_UNSUPPORTED'
  | 'INTENT_MISSING'
  | 'INTENT_EXPIRED'
  | 'SYMBOL_NOT_ALLOWED'
  | 'CURRENCY_MISMATCH'
  | 'ORDER_LIMIT_EXCEEDED'
  | 'STOPPED'
  | 'LEASE_INACTIVE'
  | 'ACCOUNT_UNRECONCILED'
  | 'RESERVATION_MISSING'
  | 'UNCONFIRMED_ATTEMPT'
  | 'ATTEMPT_ALREADY_USED'
  | 'QUOTE_MISSING'
  | 'QUOTE_MISMATCH'
  | 'QUOTE_STALE_OR_INVALID'
  | 'INSTRUMENT_RESTRICTED'
  | 'INSTRUMENT_UNVERIFIED'
  | 'MARKET_DATA_UNAVAILABLE'
  | 'MARKET_SESSION_UNVERIFIED'
  | 'MARKET_SESSION_CLOSED'
  | 'QUOTE_OUTSIDE_REGULAR_SESSION';

type ExpectedSnapshot = { version: number; stateHash: string; claimedAttemptId?: string };

/** Readiness rehearsal with a pinned test account and fixture quote; no dispatch capability. */
export async function inspectMockOrderPreflight(
  store: Pick<Store, 'read'>,
  policyInput: unknown,
  requestInput: unknown,
  now = Date.now,
) {
  const policy = mockOrderPreflightPolicySchema.safeParse(policyInput);
  const request = requestSchema.safeParse(requestInput);
  if (!policy.success || !request.success) throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');

  return evaluatePreflight(store, policy.data, request.data, now);
}

async function evaluatePreflight(
  store: Pick<Store, 'read'>,
  policy: z.infer<typeof mockOrderPreflightPolicySchema>,
  request: { intentId: string; quote: z.infer<typeof quoteSchema> | null },
  now: () => number,
  marketBlockers?: (time: number) => Blocker[],
  expected?: ExpectedSnapshot,
) {
  const { accountId, instrument: allowed, currency, maxOrderAmount, maxQuoteAgeMs } = policy;
  const { intentId, quote } = request;
  const { context, state, version, stateHash } = await store.read(accountId);
  const time = now();
  const at = new Date(time).toISOString();
  const blockers: Blocker[] = marketBlockers?.(time) ?? [];
  if (expected && (version !== expected.version || stateHash !== expected.stateHash)) blockers.push('SNAPSHOT_CHANGED');
  if (context.source !== 'mock-resource-v1' && context.source !== 'mock-buying-power-v1')
    blockers.push('ACCOUNT_PROFILE_UNSUPPORTED');

  if (state.paused) blockers.push('STOPPED');
  if (!state.ownerId || !state.leaseUntil || Date.parse(state.leaseUntil) <= time) blockers.push('LEASE_INACTIVE');
  const sale = state.sale?.intentId === intentId ? state.sale : undefined;
  const attempts = state.attempts
    .slice(state.previousRound ? 2 : 0)
    .filter((attempt) => attempt.attemptId !== sale?.buyAttemptId)
    .filter(
      (attempt) =>
        !expected ||
        version !== expected.version ||
        stateHash !== expected.stateHash ||
        attempt.attemptId !== expected.claimedAttemptId ||
        attempt.intentId !== intentId ||
        attempt.result !== null,
    );
  if (attempts.some((attempt) => !orderAttemptAcknowledgedReference(attempt) && attempt.result?.outcome !== 'not-sent'))
    blockers.push('UNCONFIRMED_ATTEMPT');
  else if (attempts.length) blockers.push('ATTEMPT_ALREADY_USED');

  try {
    if (context.source !== 'mock-buying-power-v1') requireReconciledAttemptResources(state.resources, at);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'ORDER_ATTEMPT_RESOURCE_UNRECONCILED') throw error;
    blockers.push('ACCOUNT_UNRECONCILED');
  }
  const reservation = state.resources?.reservation ?? state.buyingPowerReservation;
  if (!sale && (!reservation || reservation.intentId !== intentId)) blockers.push('RESERVATION_MISSING');

  const original = state.intents.find(({ intent }) => intent.intentId === intentId)?.intent;
  const sameInstrument = (a: typeof allowed, b: typeof allowed) => a.market === b.market && a.symbol === b.symbol;
  if (!original) {
    blockers.push('INTENT_MISSING');
  } else {
    const { instrument: target, quantity, limitPrice, side } = original.request;
    if (Date.parse(original.expiresAt) <= time) blockers.push('INTENT_EXPIRED');
    if (!sameInstrument(target, allowed)) blockers.push('SYMBOL_NOT_ALLOWED');
    if (currency !== (target.market === 'KR' ? 'KRW' : 'USD')) blockers.push('CURRENCY_MISMATCH');
    else if (
      new Money(quantity).times(limitPrice).gt(maxOrderAmount) ||
      (side === 'BUY' && reservation?.intentId === intentId && new Money(reservation.cashRemaining).gt(maxOrderAmount))
    )
      blockers.push('ORDER_LIMIT_EXCEEDED');
  }
  if (!quote) blockers.push('QUOTE_MISSING');
  else {
    if (!sameInstrument(quote.instrument, original?.request.instrument ?? allowed)) blockers.push('QUOTE_MISMATCH');
    if (!orderQuoteIsFresh(quote, time, maxQuoteAgeMs)) blockers.push('QUOTE_STALE_OR_INVALID');
  }

  return {
    blockers,
    allChecksPassed: blockers.length === 0,
    executionEnabled: false as const,
    canResume: false as const,
  };
}

export function orderQuoteIsFresh(quote: { timestamp: string; observedAt: string }, time: number, maxAgeMs: number) {
  const sourceAt = Date.parse(quote.timestamp);
  const observedAt = Date.parse(quote.observedAt);
  return sourceAt <= observedAt && observedAt <= time && time - sourceAt <= maxAgeMs;
}

/** Fetches a single policy instrument through the existing read-only adapter in a mock session. */
export async function inspectMockBrokerMarketPreflight(
  store: Pick<Store, 'read'>,
  session: Pick<ReturnType<typeof createTossOrderMockSession>, 'mode' | 'executionEnabled' | 'readonly'>,
  policyInput: unknown,
  requestInput: unknown,
  now = Date.now,
  expected?: ExpectedSnapshot,
) {
  const policy = mockOrderPreflightPolicySchema.safeParse(policyInput);
  const request = marketRequestSchema.safeParse(requestInput);
  if (!policy.success || !request.success || session.mode !== 'mock' || session.executionEnabled !== false)
    throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');

  const market = await collectOrderMarketEvidence(
    session.readonly,
    policy.data.instrument,
    policy.data.maxQuoteAgeMs,
    now,
  );
  return evaluatePreflight(
    store,
    policy.data,
    { ...request.data, quote: market.quote },
    now,
    market.blockersAt,
    expected,
  );
}

export async function collectOrderMarketEvidence(
  broker: Pick<ReadonlyBroker, 'getMarketCalendar' | 'getQuotes' | 'getInstruments'>,
  target: OrderInstrumentId,
  maxAgeMs: number,
  now: () => number,
) {
  const startedAt = now();
  const date = marketTradingDate(startedAt, target.market);
  let day: z.infer<typeof historicalCalendarSchema>['day'] | undefined;
  let calendarAt = startedAt;
  let quote: z.infer<typeof quoteSchema> | null = null;
  let unavailable = false;
  let restriction: ReturnType<typeof brokerInstrumentRestriction> = 'INSTRUMENT_UNVERIFIED';
  try {
    const calendar = await broker.getMarketCalendar(target.market, date);
    calendarAt = now();
    const parsed = historicalCalendarSchema.shape.day.safeParse(calendar.today);
    if (
      parsed.success &&
      parsed.data.market === target.market &&
      parsed.data.tradingDate === date &&
      validMarketDay(parsed.data)
    )
      day = parsed.data;
    const quotes = await broker.getQuotes([target]);
    const quoteAt = now();
    const candidate = quotes[0];
    const parsedQuote = quoteSchema.safeParse(
      candidate && {
        instrument: candidate.instrument,
        observedAt: new Date(quoteAt).toISOString(),
        timestamp: candidate.timestamp,
        price: candidate.price,
      },
    );
    if (
      quoteAt >= calendarAt &&
      quotes.length === 1 &&
      candidate?.instrument.market === target.market &&
      candidate.instrument.symbol === target.symbol &&
      candidate.currency === (target.market === 'KR' ? 'KRW' : 'USD') &&
      parsedQuote.success
    )
      quote = parsedQuote.data;
    const instruments = await broker.getInstruments([target]);
    const metadata = instruments[0];
    if (
      instruments.length === 1 &&
      metadata?.id.market === target.market &&
      metadata.id.symbol === target.symbol &&
      metadata.currency === (target.market === 'KR' ? 'KRW' : 'USD')
    )
      restriction = brokerInstrumentRestriction(metadata);
  } catch {
    unavailable = true;
  }
  return {
    quote,
    blockersAt(time: number): Blocker[] {
      const blockers: Blocker[] = unavailable ? ['MARKET_DATA_UNAVAILABLE'] : [];
      if (restriction) blockers.push(restriction);
      if (
        !day ||
        calendarAt < startedAt ||
        time < calendarAt ||
        time - startedAt > maxAgeMs ||
        marketTradingDate(time, target.market) !== date
      )
        return [...blockers, 'MARKET_SESSION_UNVERIFIED'];
      const regular = day.sessions.find((entry) => entry.type === 'regular');
      if (!regular || time < Date.parse(regular.startsAt) || time >= Date.parse(regular.endsAt))
        return [...blockers, 'MARKET_SESSION_CLOSED'];
      if (quote && Date.parse(quote.timestamp) < Date.parse(regular.startsAt))
        blockers.push('QUOTE_OUTSIDE_REGULAR_SESSION');
      return blockers;
    },
  };
}
