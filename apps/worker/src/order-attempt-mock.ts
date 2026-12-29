import { guardMockAccount } from './order-account-guard.js';
import { BrokerError } from '@hth/broker';
import { inspectMockBrokerMarketPreflight, mockOrderPreflightPolicySchema } from './order-attempt-preflight.js';
import { z } from 'zod';
import { orderAttemptCommandSchema } from '@hth/contracts';
import { requireReconciledAttemptResources } from '@hth/trading';
import type { DurableOrderResult } from '@hth/contracts';
import type { createOrderAttemptTestStore } from '@hth/database/testing';
import { createTossOrderMockSession } from '@hth/broker/testing';
type Store = ReturnType<typeof createOrderAttemptTestStore>;
/** Test composition only. No CLI/default worker wiring; the broker target stays .invalid. */
type MockDispatchOptions = {
  store: Store;
  session: ReturnType<typeof createTossOrderMockSession>;
  accountId: string;
  claim: unknown;
  resultOperationId: string;
  marketPreflight?: { policy: unknown; now?: () => number };
};

export async function dispatchOrderAttemptMockOnce(options: MockDispatchOptions) {
  return dispatchMockOnce(options);
}

/** Stop notifications and connection probes are scoped to one fake dispatch. */
export async function dispatchStopWatchedMockOrderOnce(
  options: Omit<MockDispatchOptions, 'session' | 'marketPreflight'> & {
    broker: Parameters<typeof createTossOrderMockSession>[0];
    marketPreflight: NonNullable<MockDispatchOptions['marketPreflight']>;
  },
) {
  return options.store.watchStop(options.accountId, ({ signal, checkConnection }) =>
    dispatchMockOnce(
      {
        ...options,
        session: createTossOrderMockSession({
          ...options.broker,
          signal: options.broker.signal ? AbortSignal.any([options.broker.signal, signal]) : signal,
        }),
      },
      checkConnection,
    ),
  );
}

async function dispatchMockOnce(
  options: MockDispatchOptions,
  checkStopConnection?: (expected: { version: number; stateHash: string }) => Promise<void>,
) {
  const parsed = orderAttemptCommandSchema.safeParse(options.claim);
  if (
    !parsed.success ||
    parsed.data.data.kind !== 'attempt' ||
    !z.uuid().safeParse(options.resultOperationId).success ||
    !z.uuid().safeParse(options.accountId).success
  )
    throw new Error('ORDER_ATTEMPT_INPUT_INVALID');
  if (
    options.session.mode !== 'mock' ||
    options.session.executionEnabled !== false ||
    options.session.writer.mode !== 'mock' ||
    options.session.writer.executionEnabled !== false
  )
    throw new Error('ORDER_ATTEMPT_MOCK_REQUIRED');
  const claim = parsed.data,
    attempt = parsed.data.data;
  const now = options.marketPreflight?.now ?? Date.now;
  const policy = options.marketPreflight && mockOrderPreflightPolicySchema.safeParse(options.marketPreflight.policy);
  if (policy && (!policy.success || policy.data.accountId !== options.accountId.toLowerCase()))
    throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');
  const checkPreflight = async (expected: { version: number; stateHash: string; claimedAttemptId?: string }) => {
    if (!policy?.success) throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');
    const blocker = await guardMockAccount(
      options.store,
      options.session,
      options.accountId,
      attempt.intentId,
      policy.data.maxOrderAmount,
      now,
    );
    if (blocker) return { allChecksPassed: false, blockers: [blocker] };
    return inspectMockBrokerMarketPreflight(
      options.store,
      options.session,
      policy.data,
      { intentId: attempt.intentId },
      now,
      expected,
    );
  };
  const before = await options.store.read(options.accountId);
  if (!options.marketPreflight && before.context.source === 'mock-buying-power-v1')
    throw new Error('ORDER_ATTEMPT_PREFLIGHT_INPUT_INVALID');
  if (options.marketPreflight) {
    // The store validates replay identity. A replay needs neither market reads nor an order submission.
    if (!before.journal.some((event) => event.operationId === claim.operationId)) {
      const preflight = await checkPreflight({ version: claim.expectedVersion, stateHash: claim.expectedStateHash });
      if (!preflight.allChecksPassed)
        return {
          mockWriterInvoked: false,
          snapshot: await options.store.read(options.accountId),
          preflightBlockers: preflight.blockers,
        };
    }
  }
  // Commit the immutable attempt before invoking the injected transport, outside the transaction.
  const recorded = await options.store.record(options.accountId, claim);
  if (!recorded.mockDispatchClaimed) return { mockWriterInvoked: false, snapshot: recorded.snapshot };
  const current = await options.store.read(options.accountId);
  if (
    current.state.paused ||
    current.state.ownerId !== attempt.ownerId ||
    current.state.epoch !== attempt.epoch ||
    Date.parse(current.state.leaseUntil ?? '') <= now()
  )
    throw new Error('ORDER_ATTEMPT_FENCED');
  const original = current.state.intents.find(({ intent }) => intent.intentId === attempt.intentId);
  if (!original || original.intentHash !== attempt.intentHash || Date.parse(original.intent.expiresAt) <= now())
    throw new Error('ORDER_ATTEMPT_INTENT_EXPIRED');
  if (current.context.source === 'mock-resource-v1')
    requireReconciledAttemptResources(current.state.resources, new Date(now()).toISOString());
  let preflightBlockers: Awaited<ReturnType<typeof checkPreflight>>['blockers'] | undefined;
  const beforeDispatch = options.marketPreflight
    ? async () => {
        const final = await checkPreflight({
          version: recorded.snapshot.version,
          stateHash: recorded.snapshot.stateHash,
          claimedAttemptId: attempt.attemptId,
        });
        if (!final.allChecksPassed) {
          preflightBlockers = final.blockers;
          throw new BrokerError('CANCELLED');
        }
        if (checkStopConnection) {
          try {
            await checkStopConnection(recorded.snapshot);
          } catch {
            throw new BrokerError('CANCELLED');
          }
        }
      }
    : undefined;
  let result: DurableOrderResult;
  try {
    result = await options.session.writer.submitOrder(
      { reference: '42', type: 'BROKERAGE' },
      original.intent.request,
      beforeDispatch,
    );
  } catch {
    // A thrown callback does not prove absence of a remote effect. Never generate another attempt.
    result = {
      mode: 'mock',
      executionEnabled: false,
      ownershipVerified: false,
      canApplyToLedger: false,
      canResend: false,
      replayed: false,
      clientOrderId: original.intent.request.clientOrderId,
      outcome: 'unknown',
      code: 'NETWORK_ERROR',
      status: null,
    };
  }
  const after = await options.store.read(options.accountId);
  const saved = await options.store.record(options.accountId, {
    operationId: options.resultOperationId,
    expectedVersion: after.version,
    expectedStateHash: after.stateHash,
    data: { kind: 'result', attemptId: attempt.attemptId, result },
  });
  return { mockWriterInvoked: true, snapshot: saved.snapshot, ...(preflightBlockers ? { preflightBlockers } : {}) };
}
