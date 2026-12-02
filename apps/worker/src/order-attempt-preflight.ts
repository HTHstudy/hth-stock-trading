import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { currencySchema, instantSchema } from '@hth/contracts';
import { orderAttemptAcknowledgedReference, requireReconciledAttemptResources } from '@hth/trading';
import type { createOrderAttemptTestStore } from '@hth/database/testing';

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
const policySchema = z.strictObject({
  accountId: uuid,
  instrument,
  currency: currencySchema,
  maxOrderAmount: positive,
  maxQuoteAgeMs: z.number().int().min(1).max(30_000),
});
const requestSchema = z.strictObject({
  intentId: uuid,
  quote: z
    .strictObject({
      source: z.literal('mock-quote-v1'),
      instrument,
      observedAt: instantSchema,
      timestamp: instantSchema,
      price: positive,
    })
    .nullable(),
});

type Blocker =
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
  | 'QUOTE_STALE_OR_INVALID';

/** Readiness rehearsal with a pinned test account and fixture quote; no dispatch capability. */
export async function inspectMockOrderPreflight(
  store: Pick<Store, 'read'>,
  policyInput: unknown,
  requestInput: unknown,
  now = Date.now,
) {
  const policy = policySchema.safeParse(policyInput);
  const request = requestSchema.safeParse(requestInput);
  if (!policy.success || !request.success) throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');

  const { accountId, instrument: allowed, currency, maxOrderAmount, maxQuoteAgeMs } = policy.data;
  const { intentId, quote } = request.data;
  const { context, state } = await store.read(accountId);
  const time = now();
  const at = new Date(time).toISOString();
  const blockers: Blocker[] = [];
  if (context.source !== 'mock-resource-v1') blockers.push('ACCOUNT_PROFILE_UNSUPPORTED');

  if (state.paused) blockers.push('STOPPED');
  if (!state.ownerId || !state.leaseUntil || Date.parse(state.leaseUntil) <= time) blockers.push('LEASE_INACTIVE');
  if (
    state.attempts.some(
      (attempt) => !orderAttemptAcknowledgedReference(attempt) && attempt.result?.outcome !== 'not-sent',
    )
  )
    blockers.push('UNCONFIRMED_ATTEMPT');
  else if (state.attempts.length) blockers.push('ATTEMPT_ALREADY_USED');

  try {
    requireReconciledAttemptResources(state.resources, at);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'ORDER_ATTEMPT_RESOURCE_UNRECONCILED') throw error;
    blockers.push('ACCOUNT_UNRECONCILED');
  }
  const reservation = state.resources?.reservation;
  if (!reservation || reservation.intentId !== intentId) blockers.push('RESERVATION_MISSING');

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
    const sourceAt = Date.parse(quote.timestamp);
    const observedAt = Date.parse(quote.observedAt);
    if (sourceAt > observedAt || observedAt > time || time - sourceAt > maxQuoteAgeMs)
      blockers.push('QUOTE_STALE_OR_INVALID');
  }

  return {
    blockers,
    allChecksPassed: blockers.length === 0,
    executionEnabled: false as const,
    canResume: false as const,
  };
}
