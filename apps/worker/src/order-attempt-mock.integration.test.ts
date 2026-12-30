import { once } from 'node:events';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { canonicalJson, createDatabase, contentHash } from '@hth/database';
import { createOrderAttemptTestStore, migrateTestDatabase, testDatabaseUrl } from '@hth/database/testing';
import { createTossOrderMockSession } from '@hth/broker/testing';
import { createTossOrderWriter } from '@hth/broker/toss';
import { collectMockOrderRecoveryDetail, readMockOrderRecoveryStatus } from './order-attempt-recovery.js';
import { inspectMockBrokerMarketPreflight, inspectMockOrderPreflight } from './order-attempt-preflight.js';
import { dispatchOrderAttemptMockOnce, dispatchStopWatchedMockOrderOnce } from './order-attempt-mock.js';
import { openMockSale, reviewMockBuyForSale, reviewMockRoundTrip } from './order-buying-power-review.js';
import { openMockBuyingPowerAccount } from './order-account-guard.js';
import { marketTradingDate } from '@hth/trading';
import type { OrderAttemptEventData, DurableOrderIntent } from '@hth/contracts';
const enabled = Boolean(process.env.TEST_DATABASE_URL);
let db: ReturnType<typeof createDatabase>, otherDb: ReturnType<typeof createDatabase>;
let store: ReturnType<typeof createOrderAttemptTestStore>, other: typeof store;
beforeAll(async () => {
  if (!enabled) return;
  db = createDatabase(testDatabaseUrl());
  otherDb = createDatabase(testDatabaseUrl());
  await migrateTestDatabase(db);
  store = createOrderAttemptTestStore(db, testDatabaseUrl());
  other = createOrderAttemptTestStore(otherDb, testDatabaseUrl());
}, 30000);
afterAll(async () => {
  await Promise.all([db?.close(), otherDb?.close()]);
});
const command = (snapshot: { version: number; stateHash: string }, data: OrderAttemptEventData) => ({
  operationId: randomUUID(),
  expectedVersion: snapshot.version,
  expectedStateHash: snapshot.stateHash,
  data,
});
const json = (value: unknown) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
async function fixture(
  withResources: boolean | 'buying-power' = false,
  recoveryPublicKey?: string,
  market: 'KR' | 'US' = 'KR',
) {
  const accountId = randomUUID(),
    ownerId = randomUUID(),
    attemptId = randomUUID();
  const intent: DurableOrderIntent = {
    intentId: randomUUID(),
    strategyId: randomUUID(),
    signalId: randomUUID(),
    strategyRevision: 1,
    request: {
      profile: 'limit-day-integer-v1',
      clientOrderId: randomUUID(),
      instrument: { market, symbol: market === 'KR' ? '005930' : 'AAPL' },
      side: 'BUY',
      quantity: '5',
      limitPrice: market === 'KR' ? '70000' : '100',
    },
    expiresAt: new Date(Date.now() + 600000).toISOString(),
    internalOpening: { quantity: '0', amount: '0', commission: '0', tax: '0' },
  };
  const scopeHash = 'a'.repeat(64);
  let snapshot = await store.initialize({
    source:
      withResources === 'buying-power' ? 'mock-buying-power-v1' : withResources ? 'mock-resource-v1' : 'mock-wire-v1',
    brokerId: 'toss',
    accountId,
    scopeHash,
    ...(recoveryPublicKey ? { recoveryPublicKey } : {}),
  });
  const cash = { KRW: '400000', USD: market === 'US' ? '800' : '0' };
  if (withResources === true) {
    const opening = await store.record(
      accountId,
      command(snapshot, { kind: 'resource-opening', opening: { cash, manual: [], managed: [] } }),
    );
    snapshot = (
      await store.record(
        accountId,
        command(opening.snapshot, {
          kind: 'resource-observe',
          observation: { scopeHash, observedAt: opening.event.at, cash, holdings: [] },
        }),
      )
    ).snapshot;
  }
  snapshot = (await store.record(accountId, command(snapshot, { kind: 'intent', intent }))).snapshot;
  if (withResources)
    snapshot = (
      await store.record(
        accountId,
        command(snapshot, {
          kind: 'resource-reserve',
          intentId: intent.intentId,
          cashBudget: market === 'KR' ? '351000' : '501',
        }),
      )
    ).snapshot;
  const review = (amount: string) =>
    createTossOrderMockSession({
      clientId: 'fake',
      clientSecret: 'fake',
      fetch: async (url) => {
        switch (new URL(url).pathname) {
          case '/oauth2/token':
            return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
          case '/api/v1/holdings':
            return json({
              result: {
                items: [
                  {
                    symbol: '005930',
                    name: 'mock',
                    marketCountry: 'KR',
                    currency: 'KRW',
                    quantity: '2',
                    lastPrice: '70000',
                    averagePurchasePrice: '70000',
                  },
                ],
              },
            });
          case '/api/v1/orders':
            return json({ result: { orders: [], hasNext: false, nextCursor: null } });
          case '/api/v1/buying-power':
            return json({ result: { currency: 'KRW', cashBuyingPower: amount } });
          default:
            throw new Error('FIXTURE_ROUTE');
        }
      },
    });
  const opened =
    withResources === 'buying-power'
      ? await openMockBuyingPowerAccount(store, review('351000'), accountId, ownerId)
      : await store.record(accountId, command(await store.read(accountId), { kind: 'open', ownerId }));
  const claim = command(opened.snapshot, {
    kind: 'attempt',
    intentId: intent.intentId,
    attemptId,
    intentHash: contentHash(intent),
    ownerId,
    epoch: opened.snapshot.state.epoch,
  });
  const respond = vi.fn(async () =>
    json({ result: { orderId: `mock-${attemptId}`, clientOrderId: intent.request.clientOrderId } }),
  );
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).origin).toBe('https://toss-writer.invalid');
    if (new URL(url).pathname === '/oauth2/token')
      return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
    expect(init.method).toBe('POST');
    expect(new URL(url).pathname).toBe('/api/v1/orders');
    // A separate connection can see the committed attempt before the fake transport runs.
    expect((await other.read(accountId)).state.attempts[0]).toMatchObject({ attemptId, result: null });
    return respond();
  });
  const makeSession = () =>
    createTossOrderMockSession({ clientId: 'fake-client', clientSecret: 'fake-secret', fetch: fetcher });
  const options = { store, session: makeSession(), accountId, claim, resultOperationId: randomUUID() };
  return { options, respond, fetcher, makeSession, accountId, intent, attemptId, review };
}
it.skipIf(!enabled)('의도/시도 커밋 뒤 가짜 전송하고 접수만 보존한다', async () => {
  const f = await fixture(),
    result = await dispatchOrderAttemptMockOnce(f.options);
  expect(result.mockWriterInvoked).toBe(true);
  expect(result.snapshot.state.attempts[0]!.result).toMatchObject({ outcome: 'acknowledged', canApplyToLedger: false });
  expect(result.snapshot.state.intents[0]!.intent.internalOpening.quantity).toBe('0');
  expect(result.snapshot.version).toBe(4);
  expect(f.respond).toHaveBeenCalledTimes(1);
});
it.skipIf(!enabled)('다른 pool/새 token manager로 재시작해도 DB replay는 인증/POST를 시작하지 않는다', async () => {
  const f = await fixture();
  await dispatchOrderAttemptMockOnce(f.options);
  f.fetcher.mockClear();
  const replay = await dispatchOrderAttemptMockOnce({ ...f.options, store: other, session: f.makeSession() });
  expect(replay.mockWriterInvoked).toBe(false);
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(replay.snapshot.state.attempts[0]!.result?.outcome).toBe('acknowledged');
});
it.skipIf(!enabled)('전송 직전 프로세스 중단에 해당하는 저장 시도는 후속 호출이 보내지 않는다', async () => {
  const f = await fixture();
  await store.record(f.accountId, f.options.claim);
  const restarted = await dispatchOrderAttemptMockOnce({ ...f.options, session: f.makeSession(), store: other });
  expect(restarted.mockWriterInvoked).toBe(false);
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(restarted.snapshot.state.attempts[0]!.result).toBeNull();
});
it.skipIf(!enabled)('응답 유실의 UNKNOWN을 저장하고 재시작 뒤에도 한 번만 전송한다', async () => {
  const f = await fixture();
  f.respond.mockRejectedValueOnce(new Error('PRIVATE_NETWORK_ERROR'));
  const result = await dispatchOrderAttemptMockOnce(f.options);
  expect(result.snapshot.state.attempts[0]!.result).toMatchObject({ outcome: 'unknown', code: 'NETWORK_ERROR' });
  f.fetcher.mockClear();
  await dispatchOrderAttemptMockOnce({ ...f.options, session: f.makeSession() });
  expect(f.fetcher).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('PRIVATE');
});
it.skipIf(!enabled)('접수 뒤 DB 저장 실패는 미확인으로 남고 재시작이 다시 보내지 않는다', async () => {
  const f = await fixture(),
    record = vi.fn<typeof store.record>(async (id, input) => {
      if ((input as { data?: { kind?: string } }).data?.kind === 'result')
        throw new Error('ORDER_ATTEMPT_DATABASE_FAILED');
      return store.record(id, input);
    });
  await expect(dispatchOrderAttemptMockOnce({ ...f.options, store: { ...store, record } })).rejects.toThrow(
    'ORDER_ATTEMPT_DATABASE_FAILED',
  );
  expect((await other.read(f.accountId)).state.attempts[0]!.result).toBeNull();
  f.fetcher.mockClear();
  await dispatchOrderAttemptMockOnce({ ...f.options, session: f.makeSession(), store: other });
  expect(f.fetcher).not.toHaveBeenCalled();
});
it.skipIf(!enabled)('claim 이후 전송 전 정지가 확인되면 가짜 통신도 시작하지 않는다', async () => {
  const f = await fixture(),
    read = vi.fn<typeof store.read>(async (id) => {
      const snapshot = await store.read(id);
      if (snapshot.state.attempts.length && !snapshot.state.paused) {
        await store.record(f.accountId, command(snapshot, { kind: 'pause' }));
        return store.read(id);
      }
      return snapshot;
    });
  await expect(dispatchOrderAttemptMockOnce({ ...f.options, store: { ...store, read } })).rejects.toThrow(
    'ORDER_ATTEMPT_FENCED',
  );
  expect(f.fetcher).not.toHaveBeenCalled();
  expect((await store.read(f.accountId)).state.paused).toBe(true);
});
it.skipIf(!enabled)('가짜 전송 중 정지는 원래 응답을 버리거나 자동 청산하지 않는다', async () => {
  const f = await fixture();
  f.respond.mockImplementationOnce(async () => {
    await store.record(f.accountId, command(await store.read(f.accountId), { kind: 'pause' }));
    return json({ result: { orderId: `mock-${f.attemptId}`, clientOrderId: f.intent.request.clientOrderId } });
  });
  const result = await dispatchOrderAttemptMockOnce(f.options);
  expect(result.snapshot.state.paused).toBe(true);
  expect(result.snapshot.state.attempts[0]!.result?.outcome).toBe('acknowledged');
  expect(f.respond).toHaveBeenCalledTimes(1);
});
it.skipIf(!enabled)('닫힌 운영 writer를 테스트 실행기로 바꿔 전달하지 못한다', async () => {
  const f = await fixture(),
    before = await store.read(f.accountId);
  await expect(
    dispatchOrderAttemptMockOnce({
      ...f.options,
      session: { ...f.options.session, writer: createTossOrderWriter() } as unknown as typeof f.options.session,
    }),
  ).rejects.toThrow('ORDER_ATTEMPT_MOCK_REQUIRED');
  expect((await store.read(f.accountId)).stateHash).toBe(before.stateHash);
  expect(f.fetcher).not.toHaveBeenCalled();
});

it.skipIf(!enabled)('인증 실패는 writer 호출과 주문 POST 미진입을 구분해 저장한다', async () => {
  const f = await fixture();
  const fetcher = vi.fn(async (url: string) => {
    expect(new URL(url).origin).toBe('https://toss-writer.invalid');
    expect(new URL(url).pathname).toBe('/oauth2/token');
    return new Response('{}', { status: 403 });
  });
  const session = createTossOrderMockSession({ clientId: 'fake', clientSecret: 'fake', fetch: fetcher });
  const result = await dispatchOrderAttemptMockOnce({ ...f.options, session });
  expect(result.mockWriterInvoked).toBe(true);
  expect(result.snapshot.state.attempts[0]!.result).toMatchObject({ outcome: 'not-sent', code: 'PERMISSION_DENIED' });
  expect(fetcher).toHaveBeenCalledTimes(1);
  await dispatchOrderAttemptMockOnce({ ...f.options, session: f.makeSession() });
  expect(f.fetcher).not.toHaveBeenCalled();
});

it.skipIf(!enabled)('시도 커밋 뒤 확인한 자원 불일치는 가짜 인증과 주문 호출을 모두 막는다', async () => {
  const f = await fixture(true);
  const read = vi.fn<typeof store.read>(async (id) => {
    const snapshot = await store.read(id);
    const event = snapshot.journal.at(-1)!;
    if (event.data.kind !== 'attempt') return snapshot;
    const changed = await other.record(
      id,
      command(snapshot, {
        kind: 'resource-observe',
        observation: {
          scopeHash: snapshot.context.scopeHash,
          observedAt: event.at,
          cash: { KRW: '399000', USD: '0' },
          holdings: [],
        },
      }),
    );
    return changed.snapshot;
  });
  await expect(dispatchOrderAttemptMockOnce({ ...f.options, store: { ...store, read } })).rejects.toThrow(
    'ORDER_ATTEMPT_RESOURCE_UNRECONCILED',
  );
  expect(f.fetcher).not.toHaveBeenCalled();
  const snapshot = await other.read(f.accountId);
  expect(snapshot.state.attempts[0]!.result).toBeNull();
  expect(snapshot.state.resources?.reservation?.cashRemaining).toBe('351000');
});

async function recoveryFixture(
  status: 'acknowledged' | 'missing' | 'unknown' = 'acknowledged',
  recoveryPublicKey?: string,
) {
  const f = await fixture(true, recoveryPublicKey);
  if (status === 'unknown') f.respond.mockRejectedValueOnce(new Error('FIXTURE_RESPONSE_LOST'));
  if (status === 'missing') await store.record(f.accountId, f.options.claim);
  else await dispatchOrderAttemptMockOnce(f.options);
  const paused = await store.record(f.accountId, command(await store.read(f.accountId), { kind: 'pause' }));
  const input = {
    accountId: f.accountId,
    attemptId: f.attemptId,
    operationId: randomUUID(),
    expectedVersion: paused.snapshot.version,
    expectedStateHash: paused.snapshot.stateHash,
  };
  const reference = `mock-${f.attemptId}`;
  const orderedAt = paused.snapshot.state.attempts[0]!.claimedAt;
  const detail = {
    orderId: reference,
    symbol: '005930',
    side: 'BUY',
    orderType: 'LIMIT',
    timeInForce: 'DAY',
    status: 'PARTIAL_FILLED',
    price: '70000',
    quantity: '5',
    currency: 'KRW',
    orderedAt,
    execution: {
      filledQuantity: '2',
      averageFilledPrice: '70000',
      filledAmount: '140000',
      commission: '7',
      tax: '0',
      filledAt: orderedAt,
      settlementDate: null,
    },
  };
  const readDetail = vi.fn(async () => json({ result: detail }));
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).origin).toBe('https://toss-writer.invalid');
    if (new URL(url).pathname === '/oauth2/token')
      return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
    expect(init.method).toBe('GET');
    expect(new URL(url).pathname).toBe(`/api/v1/orders/${reference}`);
    expect(new Headers(init.headers).get('x-tossinvest-account')).toBe('42');
    return readDetail();
  });
  const session = createTossOrderMockSession({ clientId: 'fake-client', clientSecret: 'fake-secret', fetch: fetcher });
  return { ...f, input, session, lookupFetch: fetcher, readDetail, detail, paused: paused.snapshot };
}
it.skipIf(!enabled)('저장된 접수 ID만 조회하고 증거를 재조회해도 통신과 기장은 반복하지 않는다', async () => {
  const f = await recoveryFixture();
  const found = await collectMockOrderRecoveryDetail(store, f.session, f.input);
  expect(found.event.data).toMatchObject({
    kind: 'recovery-detail',
    evidence: { outcome: 'observed', observation: { state: 'partial', execution: { quantity: '2' } } },
  });
  expect(found.snapshot.state).toEqual(f.paused.state);
  expect(found.mockDispatchClaimed).toBe(false);
  f.lookupFetch.mockClear();
  expect((await collectMockOrderRecoveryDetail(other, f.session, f.input)).replayed).toBe(true);
  expect(f.lookupFetch).not.toHaveBeenCalled();
  if (found.event.data.kind !== 'recovery-detail' || found.event.data.evidence.outcome !== 'observed')
    throw new Error('FIXTURE_EVIDENCE_REQUIRED');
  const observed = await store.record(
    f.accountId,
    command(found.snapshot, {
      kind: 'observe-fill',
      attemptId: f.attemptId,
      observation: found.event.data.evidence.observation,
    }),
  );
  const booked = await other.record(
    f.accountId,
    command(observed.snapshot, { kind: 'apply-fill', attemptId: f.attemptId, observationSequence: 1 }),
  );
  expect(booked.snapshot.state.resources?.balances.cash.KRW).toBe('259993');
});
it.skipIf(!enabled)('응답 유실 시 주문 ID를 추정 조회하지 않고 수동 사유만 보존한다', async () => {
  const f = await recoveryFixture('missing');
  await expect(collectMockOrderRecoveryDetail(store, f.session, f.input)).rejects.toThrow(
    'ORDER_ATTEMPT_RECOVERY_BLOCKED',
  );
  expect(f.lookupFetch).not.toHaveBeenCalled();
  const review = await store.record(
    f.accountId,
    command(f.paused, { kind: 'recovery-review', attemptId: f.attemptId, reason: 'unverified-candidate' }),
  );
  expect(review.snapshot.state).toEqual(f.paused.state);
  expect(review.event.data).toEqual({
    kind: 'recovery-review',
    attemptId: f.attemptId,
    reason: 'unverified-candidate',
  });
  expect((await other.read(f.accountId)).state.resources?.reservation?.cashRemaining).toBe('351000');
  await expect(
    store.record(
      f.accountId,
      command(review.snapshot, { kind: 'resource-release', intentId: f.intent.intentId, reason: 'not-sent' }),
    ),
  ).rejects.toThrow('ORDER_ATTEMPT_RESOURCE_RELEASE_BLOCKED');
});
it.skipIf(!enabled).each(['http-404', 'invalid-response'] as const)(
  '상세 조회 실패 %s는 접수나 예약을 변경하지 않는다',
  async (outcome) => {
    const f = await recoveryFixture();
    f.readDetail.mockResolvedValueOnce(
      outcome === 'http-404'
        ? new Response('{}', { status: 404 })
        : json({ result: { ...f.detail, orderId: 'unrelated-order' } }),
    );
    const recorded = await collectMockOrderRecoveryDetail(store, f.session, f.input);
    expect(recorded.event.data).toMatchObject({ kind: 'recovery-detail', evidence: { outcome } });
    expect(recorded.snapshot.state).toEqual(f.paused.state);
  },
);
it.skipIf(!enabled)('조회 도중 계좌 제어가 바뀌면 낡은 증거를 저장하지 않는다', async () => {
  const f = await recoveryFixture();
  f.readDetail.mockImplementationOnce(async () => {
    await other.record(f.accountId, command(f.paused, { kind: 'open', ownerId: randomUUID() }));
    return json({ result: f.detail });
  });
  await expect(collectMockOrderRecoveryDetail(store, f.session, f.input)).rejects.toThrow('ORDER_ATTEMPT_STALE');
  expect((await other.read(f.accountId)).journal.some((event) => event.data.kind === 'recovery-detail')).toBe(false);
});

type RecoveryAck = Extract<OrderAttemptEventData, { kind: 'recovery-ack' }>;

async function signedRecoveryFixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pin = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const f = await recoveryFixture('unknown', pin);
  const claim = f.paused.journal.find((event) => event.data.kind === 'attempt')!;
  const result = f.paused.journal.find((event) => event.data.kind === 'result')!;
  const receipt: RecoveryAck['receipt'] = {
    format: 'mock-order-ack-v1',
    proofId: randomUUID(),
    accountId: f.accountId,
    scopeHash: f.paused.context.scopeHash,
    attemptId: f.attemptId,
    intentHash: contentHash(f.intent),
    claimEventHash: claim.eventHash,
    unknownEventHash: result.eventHash,
    clientOrderId: f.intent.request.clientOrderId,
    reference: f.detail.orderId,
    capturedAt: result.at,
  };
  const signed = (value = receipt): RecoveryAck => ({
    kind: 'recovery-ack',
    receipt: value,
    signature: sign(null, Buffer.from(canonicalJson(value)), privateKey).toString('hex'),
  });
  const recoveryCommand = (data = signed()) => ({ ...command(f.paused, data), operationId: data.receipt.proofId });
  return { ...f, receipt, signed, recoveryCommand };
}

it.skipIf(!enabled)('서명 영수증 복구는 미확인 기록을 보존하고 확인된 ID의 가짜 상세 조회를 연다', async () => {
  const f = await signedRecoveryFixture();
  const record = f.recoveryCommand();
  const results = await Promise.all([store.record(f.accountId, record), other.record(f.accountId, record)]);
  expect(results.map((item) => item.replayed).sort()).toEqual([false, true]);
  const recovered = await other.read(f.accountId);
  expect(recovered.state.attempts[0]).toMatchObject({
    result: { outcome: 'unknown' },
    recoveredAcknowledgement: { reference: f.detail.orderId, proofId: f.receipt.proofId },
  });
  expect(recovered.state.resources).toEqual(f.paused.state.resources);
  expect(recovered.state.paused).toBe(true);
  expect(recovered).toMatchObject({
    canApplyToLedger: false,
    canResend: false,
    canResume: false,
    executionEnabled: false,
  });
  const detail = await collectMockOrderRecoveryDetail(other, f.session, {
    ...f.input,
    expectedVersion: recovered.version,
    expectedStateHash: recovered.stateHash,
  });
  expect(detail.event.data).toMatchObject({
    kind: 'recovery-detail',
    reference: f.detail.orderId,
    evidence: { outcome: 'observed' },
  });
  expect(detail.snapshot.state.attempts[0]!.fills).toBeUndefined();
  expect(await readMockOrderRecoveryStatus(other, { accountId: f.accountId, attemptId: f.attemptId })).toMatchObject({
    basis: 'signed-test-receipt',
    nextStep: 'review-known-order',
    latestDetail: 'observed',
    reservationHeld: true,
  });

  const second = f.signed({ ...f.receipt, proofId: randomUUID() });
  await expect(
    store.record(f.accountId, { ...command(detail.snapshot, second), operationId: second.receipt.proofId }),
  ).rejects.toThrow('ORDER_ATTEMPT_RECOVERY_BLOCKED');
});

it.skipIf(!enabled)('변조된 서명, 다른 키, 다른 시도의 이력 해시는 복구 근거가 될 수 없다', async () => {
  const f = await signedRecoveryFixture();
  const signed = f.signed();
  const wrongKey = generateKeyPairSync('ed25519').privateKey;
  const wrongSignature = sign(null, Buffer.from(canonicalJson(f.receipt)), wrongKey).toString('hex');
  for (const data of [
    { ...signed, receipt: { ...f.receipt, reference: 'tampered-reference' } },
    { ...signed, signature: wrongSignature },
    f.signed({ ...f.receipt, claimEventHash: f.receipt.unknownEventHash }),
  ]) {
    await expect(store.record(f.accountId, f.recoveryCommand(data))).rejects.toThrow(
      'ORDER_ATTEMPT_RECOVERY_PROOF_INVALID',
    );
  }
  const mismatched = f.signed({ ...f.receipt, accountId: randomUUID() });
  await expect(store.record(f.accountId, f.recoveryCommand(mismatched))).rejects.toThrow(
    'ORDER_ATTEMPT_RECOVERY_BLOCKED',
  );
  await expect(store.record(f.accountId, { ...f.recoveryCommand(), operationId: randomUUID() })).rejects.toThrow(
    'ORDER_ATTEMPT_RECOVERY_PROOF_INVALID',
  );
  expect((await other.read(f.accountId)).stateHash).toBe(f.paused.stateHash);
  expect(f.lookupFetch).not.toHaveBeenCalled();
});

it.skipIf(!enabled)('상태 조회는 회신 없는 주문을 수동 확인으로 분류하고 원장과 예약을 유지한다', async () => {
  const f = await recoveryFixture('unknown');
  const input = { accountId: f.accountId, attemptId: f.attemptId };
  const review = await store.record(
    f.accountId,
    command(f.paused, {
      kind: 'recovery-review',
      attemptId: f.attemptId,
      reason: 'no-correlated-evidence',
    }),
  );
  expect(await readMockOrderRecoveryStatus(other, input)).toEqual({
    basis: 'unknown',
    paused: true,
    reservationHeld: true,
    latestDetail: null,
    latestManualReason: 'no-correlated-evidence',
    nextStep: 'provider-correlation-required',
    executionEnabled: false,
    canResend: false,
    canResume: false,
  });
  expect((await store.read(f.accountId)).stateHash).toBe(review.snapshot.stateHash);
  expect(f.lookupFetch).not.toHaveBeenCalled();
});

function preflightInputs(f: Awaited<ReturnType<typeof fixture>>, at: number) {
  const timestamp = new Date(at).toISOString();
  return {
    policy: {
      accountId: f.accountId,
      instrument: f.intent.request.instrument,
      currency: 'KRW',
      maxOrderAmount: '351000',
      maxQuoteAgeMs: 5_000,
    },
    request: {
      intentId: f.intent.intentId,
      quote: {
        source: 'mock-quote-v1',
        instrument: f.intent.request.instrument,
        price: '70000',
        timestamp,
        observedAt: timestamp,
      },
    },
  };
}

it.skipIf(!enabled)('사전 점검은 주문·예약 금액과 시세의 종목 및 시각을 독립적으로 확인한다', async () => {
  const f = await fixture(true),
    before = await store.read(f.accountId);
  const at = Date.parse(before.journal.at(-1)!.at);
  const { policy, request } = preflightInputs(f, at);
  expect(await inspectMockOrderPreflight(other, policy, request, () => at)).toEqual({
    blockers: [],
    allChecksPassed: true,
    executionEnabled: false,
    canResume: false,
  });
  expect(
    await inspectMockOrderPreflight(
      other,
      { ...policy, maxOrderAmount: '350999' },
      {
        ...request,
        quote: {
          ...request.quote,
          instrument: { market: 'KR', symbol: '000660' },
          timestamp: new Date(at - 5001).toISOString(),
        },
      },
      () => at,
    ),
  ).toMatchObject({
    allChecksPassed: false,
    blockers: ['ORDER_LIMIT_EXCEEDED', 'QUOTE_MISMATCH', 'QUOTE_STALE_OR_INVALID'],
  });
  expect((await store.read(f.accountId)).stateHash).toBe(before.stateHash);
  expect(f.fetcher).not.toHaveBeenCalled();
});

it.skipIf(!enabled)('응답 유실 뒤 다른 DB 연결에서는 신규 주문을 막고 수동 검토까지 예약을 보존한다', async () => {
  const f = await fixture(true);
  f.respond.mockRejectedValueOnce(new Error('FIXTURE_RESPONSE_LOST'));
  const lost = await dispatchOrderAttemptMockOnce(f.options);
  expect(lost.snapshot.state.attempts[0]?.result?.outcome).toBe('unknown');
  expect(f.respond).toHaveBeenCalledTimes(1);
  const reserved = lost.snapshot.state.resources?.reservation;
  f.fetcher.mockClear();
  const paused = await other.record(f.accountId, command(await other.read(f.accountId), { kind: 'pause' }));
  const at = Date.parse(paused.event.at);
  const { policy, request } = preflightInputs(f, at);
  expect(await inspectMockOrderPreflight(other, policy, request, () => at)).toMatchObject({
    allChecksPassed: false,
    blockers: expect.arrayContaining(['STOPPED', 'UNCONFIRMED_ATTEMPT']),
  });
  const replay = await dispatchOrderAttemptMockOnce({ ...f.options, store: other, session: f.makeSession() });
  expect(replay.mockWriterInvoked).toBe(false);
  const candidate = {
    ...f.intent,
    intentId: randomUUID(),
    signalId: randomUUID(),
    request: { ...f.intent.request, clientOrderId: randomUUID() },
  };
  const recorded = await other.record(f.accountId, command(paused.snapshot, { kind: 'intent', intent: candidate }));
  await expect(
    other.record(
      f.accountId,
      command(recorded.snapshot, { kind: 'resource-reserve', intentId: candidate.intentId, cashBudget: '351000' }),
    ),
  ).rejects.toThrow('ORDER_ATTEMPT_RESOURCE_UNAVAILABLE');
  const review = await other.record(
    f.accountId,
    command(recorded.snapshot, { kind: 'recovery-review', attemptId: f.attemptId, reason: 'no-correlated-evidence' }),
  );
  expect(await readMockOrderRecoveryStatus(other, { accountId: f.accountId, attemptId: f.attemptId })).toMatchObject({
    basis: 'unknown',
    reservationHeld: true,
    nextStep: 'provider-correlation-required',
  });
  expect(review.snapshot.state.resources?.reservation).toEqual(reserved);
  expect(f.fetcher).not.toHaveBeenCalled();
});

const stockFixture = {
  symbol: '005930',
  name: 'fixture',
  market: 'KOSPI',
  status: 'ACTIVE',
  currency: 'KRW',
  koreanMarketDetail: { krxTradingSuspended: false, nxtSupported: true, nxtTradingSuspended: false },
};
it.skipIf(!enabled)('읽기 전용 어댑터의 시세와 달력으로 정규장 경계, 휴장 및 불명 달력을 구분한다', async () => {
  const f = await fixture(true);
  const before = await store.read(f.accountId);
  let now = Date.parse('2026-12-02T00:00:01Z');
  let quoteAt = '2026-12-02T00:00:00Z';
  const regularMarket = { startTime: '2026-12-02T00:00:00Z', endTime: '2026-12-02T06:30:00Z' };
  const regularDay = { date: '2026-12-02', integrated: { preMarket: null, regularMarket, afterMarket: null } };
  const calendar = vi.fn<() => unknown>(() => regularDay);
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://toss-writer.invalid');
    if (parsed.pathname === '/oauth2/token')
      return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
    expect(init.method).toBe('GET');
    if (parsed.pathname === '/api/v1/market-calendar/KR') {
      expect(parsed.searchParams.get('date')).toBe('2026-12-02');
      return json({
        result: {
          today: calendar(),
          previousBusinessDay: { date: '2026-12-01', integrated: null },
          nextBusinessDay: { date: '2026-12-03', integrated: null },
        },
      });
    }
    if (parsed.pathname === '/api/v1/stocks') return json({ result: [stockFixture] });
    expect(parsed.pathname).toBe('/api/v1/prices');
    expect(parsed.searchParams.get('symbols')).toBe('005930');
    return json({ result: [{ symbol: '005930', lastPrice: '70000', currency: 'KRW', timestamp: quoteAt }] });
  });
  const session = createTossOrderMockSession({ clientId: 'fake', clientSecret: 'fake', fetch: fetcher });
  const { policy } = preflightInputs(f, now);
  const run = () =>
    inspectMockBrokerMarketPreflight(store, session, policy, { intentId: f.intent.intentId }, () => now);
  const open = await run();
  expect(open.blockers.filter((code) => code.startsWith('MARKET_') || code.startsWith('QUOTE_'))).toEqual([]);
  expect(open.executionEnabled).toBe(false);

  quoteAt = '2026-12-01T23:59:59Z';
  expect((await run()).blockers).toContain('QUOTE_OUTSIDE_REGULAR_SESSION');
  quoteAt = '2026-12-01T23:59:00Z';
  expect((await run()).blockers).toContain('QUOTE_STALE_OR_INVALID');

  now = Date.parse(regularMarket.endTime);
  expect((await run()).blockers).toContain('MARKET_SESSION_CLOSED');
  now = Date.parse('2026-12-02T00:00:01Z');
  calendar.mockReturnValueOnce({ date: regularDay.date, integrated: null });
  expect((await run()).blockers).toContain('MARKET_SESSION_CLOSED');
  calendar.mockReturnValueOnce({ date: regularDay.date });
  expect((await run()).blockers).toContain('MARKET_SESSION_UNVERIFIED');
  expect((await store.read(f.accountId)).stateHash).toBe(before.stateHash);
});

it
  .skipIf(!enabled)
  .each([
    'ready',
    'close',
    'stale',
    'pause',
    'krx-halted',
    'nxt-halted',
    'symbol-unverified',
    'local-stop',
    'db-gap',
    'in-flight',
    'watched-ready',
    'buying-power-ready',
    'buying-power-sale-blocked',
    'buying-power-changed',
    'buying-power-resume',
    'manual-open',
    'manual-filled',
    'cash-reduced',
    'history-incomplete',
    'history-error',
    'manual-before-claim',
    'watched-stop',
    'watch-disconnect',
    'watch-probe-fault',
  ] as const)('가짜 POST 직전 재검증 %s는 최신 시세·세션·계좌 상태만 사용한다', async (scenario) => {
  const buyingPower = scenario.startsWith('buying-power-');
  const f = await fixture(buyingPower ? 'buying-power' : true);
  if (scenario === 'buying-power-resume') {
    const paused = await store.record(f.accountId, command(await store.read(f.accountId), { kind: 'pause' }));
    await expect(
      store.record(f.accountId, command(paused.snapshot, { kind: 'open', ownerId: randomUUID() })),
    ).rejects.toThrow('RESOURCE_UNAVAILABLE');
    await expect(openMockBuyingPowerAccount(store, f.review('350999'), f.accountId, randomUUID())).rejects.toThrow(
      'OPEN_BLOCKED',
    );
    expect((await other.read(f.accountId)).state.paused).toBe(true);
    const resumed = await openMockBuyingPowerAccount(store, f.review('351000'), f.accountId, randomUUID());
    expect(resumed.snapshot.state.paused).toBe(false);
    expect(resumed.snapshot.state.buyingPowerReservation).toEqual(paused.snapshot.state.buyingPowerReservation);
    expect(resumed.snapshot.state.resources).toBeUndefined();
    return;
  }
  if (buyingPower) {
    await expect(dispatchOrderAttemptMockOnce(f.options)).rejects.toThrow('PREFLIGHT_INPUT_INVALID');
    expect(f.fetcher).not.toHaveBeenCalled();
  }
  const before = await store.read(f.accountId);
  const start = Date.parse(before.journal.at(-1)!.at);
  const date = marketTradingDate(start, 'KR');
  const midnight = Date.parse(`${date}T00:00:00+09:00`);
  const iso = (value: number) => new Date(value).toISOString();
  let now = start;
  const end = Math.min(start + 2000, midnight + 86_400_000);
  const regular = { startTime: iso(Math.max(start - 10_000, midnight)), endTime: iso(end) };
  let calendarReads = 0;
  let quoteReads = 0;
  let instrumentReads = 0;
  let boundaryTriggered = false;
  const controller = new AbortController();
  const post = vi.fn(async () => {
    expect((await other.read(f.accountId)).state.attempts[0]).toMatchObject({ attemptId: f.attemptId, result: null });
    if (scenario === 'in-flight') {
      const current = await other.read(f.accountId);
      await other.record(f.accountId, command(current, { kind: 'pause' }));
      controller.abort();
      throw new Error('FIXTURE_IN_FLIGHT_ABORT');
    }
    return json({ result: { orderId: 'mock-guard-order', clientOrderId: f.intent.request.clientOrderId } });
  });
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const target = new URL(url);
    expect(target.origin).toBe('https://toss-writer.invalid');
    switch (target.pathname) {
      case '/oauth2/token':
        return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
      case '/api/v1/market-calendar/KR':
        expect(init.method).toBe('GET');
        calendarReads++;
        return json({
          result: {
            today: { date, integrated: { preMarket: null, regularMarket: regular, afterMarket: null } },
            previousBusinessDay: { date: iso(midnight + 9 * 3600000 - 86400000).slice(0, 10), integrated: null },
            nextBusinessDay: { date: iso(midnight + 9 * 3600000 + 86400000).slice(0, 10), integrated: null },
          },
        });
      case '/api/v1/prices':
        expect(init.method).toBe('GET');
        quoteReads++;
        if (quoteReads === 2) {
          if (scenario === 'close') now = end;
          if (scenario === 'pause') {
            const current = await other.read(f.accountId);
            await other.record(f.accountId, command(current, { kind: 'pause' }));
          }
        }
        return json({
          result: [
            {
              symbol: '005930',
              lastPrice: '70000',
              currency: 'KRW',
              timestamp: iso(now - (quoteReads === 2 && scenario === 'stale' ? 6000 : 0)),
            },
          ],
        });
      case '/api/v1/stocks': {
        expect(init.method).toBe('GET');
        expect(target.searchParams.get('symbols')).toBe('005930');
        instrumentReads++;
        const detail =
          instrumentReads === 2
            ? {
                ...stockFixture.koreanMarketDetail,
                krxTradingSuspended: scenario === 'krx-halted',
                nxtTradingSuspended: scenario === 'symbol-unverified' ? null : scenario === 'nxt-halted',
              }
            : stockFixture.koreanMarketDetail;
        return json({ result: [{ ...stockFixture, koreanMarketDetail: detail }] });
      }
      case '/api/v1/holdings':
        return json({
          result: {
            items: [
              {
                symbol: '005930',
                name: 'mock',
                marketCountry: 'KR',
                currency: 'KRW',
                quantity: scenario === 'buying-power-changed' && instrumentReads === 1 ? '3' : '2',
                lastPrice: '70000',
                averagePurchasePrice: '70000',
              },
            ],
          },
        });
      case '/api/v1/buying-power':
        return json({
          result: {
            currency: 'KRW',
            cashBuyingPower: scenario === 'cash-reduced' && instrumentReads === 1 ? '350999' : '351000',
          },
        });
      case '/api/v1/orders':
        if (init.method === 'GET') {
          const open = target.searchParams.get('status') === 'OPEN';
          if (scenario === 'history-error' && !open) throw new Error('FIXTURE_HISTORY_UNAVAILABLE');
          const manual = open
            ? scenario === 'manual-open'
            : scenario === 'manual-filled' || scenario === 'manual-before-claim';
          const incomplete = !open && scenario === 'history-incomplete';
          return json({
            result: {
              orders:
                manual && (scenario === 'manual-before-claim' || instrumentReads === 1)
                  ? [
                      {
                        orderId: 'manual',
                        symbol: '000660',
                        side: 'BUY',
                        orderType: 'LIMIT',
                        timeInForce: 'DAY',
                        status: open ? 'PENDING' : 'FILLED',
                        quantity: '1',
                        currency: 'KRW',
                        orderedAt: iso(start),
                        execution: {
                          filledQuantity: open ? '0' : '1',
                          averageFilledPrice: null,
                          filledAmount: null,
                          commission: null,
                          tax: null,
                          filledAt: null,
                          settlementDate: null,
                        },
                      },
                    ]
                  : [],
              hasNext: incomplete,
              nextCursor: incomplete ? 'next' : null,
            },
          });
        }
        expect(init.method).toBe('POST');
        return post();
      default:
        throw new Error('FIXTURE_ROUTE');
    }
  });
  const session = createTossOrderMockSession({
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
    fetch: fetcher,
    signal: controller.signal,
  });
  const boundaryStore = {
    ...store,
    async read(accountId: unknown) {
      const snapshot = await store.read(accountId);
      if (
        !boundaryTriggered &&
        instrumentReads === 2 &&
        (scenario === 'local-stop' ||
          scenario === 'db-gap' ||
          scenario === 'watched-stop' ||
          scenario === 'watch-disconnect')
      ) {
        boundaryTriggered = true;
        if (scenario === 'watch-disconnect') {
          const stopped = await otherDb.db.$client.query<{ terminated: boolean }>(
            "SELECT pg_terminate_backend(pid, 1000) AS terminated FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'hth-order-stop-watch'",
          );
          expect(stopped.rows).toEqual([{ terminated: true }]);
        } else {
          await other.record(f.accountId, command(snapshot, { kind: 'pause' }));
          if (scenario === 'local-stop') controller.abort();
        }
      }
      return snapshot;
    },
  };
  const { policy } = preflightInputs(f, start);
  const options = { ...f.options, store: boundaryStore, session, marketPreflight: { policy, now: () => now } };
  const watched =
    scenario === 'watched-ready' ||
    scenario === 'watched-stop' ||
    scenario === 'watch-disconnect' ||
    scenario === 'watch-probe-fault';
  const watchedStore: typeof store =
    scenario === 'watch-probe-fault'
      ? {
          ...boundaryStore,
          watchStop: (id, operation) =>
            store.watchStop(id, (watch) =>
              operation({
                ...watch,
                checkConnection: async () => {
                  throw new Error('FIXTURE_WATCH_PROBE_TIMED_OUT');
                },
              }),
            ),
        }
      : boundaryStore;
  const run = () =>
    watched
      ? dispatchStopWatchedMockOrderOnce({
          ...options,
          store: watchedStore,
          broker: { clientId: 'fake-client', clientSecret: 'fake-secret', fetch: fetcher, signal: controller.signal },
        })
      : dispatchOrderAttemptMockOnce(options);
  const result = await run();
  if (buyingPower) {
    expect(result.snapshot.state.resources).toBeUndefined();
    expect(await readMockOrderRecoveryStatus(other, { accountId: f.accountId, attemptId: f.attemptId })).toMatchObject({
      reservationHeld: true,
    });
    expect(result.snapshot.state.buyingPowerReservation).toEqual({
      intentId: f.intent.intentId,
      cashRemaining: '351000',
    });
  }
  const accountBlockers: Partial<Record<string, string>> = {
    'buying-power-changed': 'ACCOUNT_ACTIVITY_UNVERIFIED',
    'manual-open': 'EXTERNAL_ORDER',
    'manual-before-claim': 'EXTERNAL_ORDER',
    'manual-filled': 'EXTERNAL_ORDER',
    'cash-reduced': 'BUYING_POWER_INSUFFICIENT',
    'history-incomplete': 'ACCOUNT_ACTIVITY_UNVERIFIED',
    'history-error': 'ACCOUNT_ACTIVITY_UNVERIFIED',
  };
  const accountBlocker = accountBlockers[scenario];
  if (accountBlocker) {
    expect(post).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      preflightBlockers: [accountBlocker],
      snapshot: { state: { paused: true, ownerId: null } },
    });
    expect(result.snapshot.state.resources?.reservation).toEqual(before.state.resources?.reservation);
    if (scenario === 'history-incomplete' || scenario === 'history-error' || scenario === 'manual-before-claim') {
      expect(result.snapshot.state.attempts).toHaveLength(0);
    } else {
      expect(result.snapshot.state.attempts[0]?.result?.outcome).toBe('not-sent');
    }
    expect((await other.read(f.accountId)).state.paused).toBe(true);
    const calls = fetcher.mock.calls.length;
    expect((await run()).mockWriterInvoked).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(calls);
    return;
  }
  expect(calendarReads).toBe(2);
  expect(quoteReads).toBe(2);
  expect(instrumentReads).toBe(2);
  expect(result.snapshot.state.resources?.reservation).toEqual(before.state.resources?.reservation);
  if (
    scenario === 'buying-power-ready' ||
    scenario === 'buying-power-sale-blocked' ||
    scenario === 'ready' ||
    scenario === 'watched-ready' ||
    scenario === 'db-gap' ||
    scenario === 'in-flight'
  ) {
    expect(post).toHaveBeenCalledTimes(1);
    expect(result.snapshot.state.attempts[0]?.result?.outcome).toBe(
      scenario === 'in-flight' ? 'unknown' : 'acknowledged',
    );
    expect(result.snapshot.state.paused).toBe(scenario === 'db-gap' || scenario === 'in-flight');
  } else {
    expect(post).not.toHaveBeenCalled();
    const expectedBlocker = {
      close: 'MARKET_SESSION_CLOSED',
      stale: 'QUOTE_STALE_OR_INVALID',
      pause: 'STOPPED',
      'krx-halted': 'INSTRUMENT_RESTRICTED',
      'nxt-halted': 'INSTRUMENT_RESTRICTED',
      'symbol-unverified': 'INSTRUMENT_UNVERIFIED',
      'local-stop': undefined,
      'buying-power-changed': undefined,
      'buying-power-ready': undefined,
      'buying-power-sale-blocked': undefined,
      'manual-before-claim': undefined,
      'manual-open': undefined,
      'manual-filled': undefined,
      'cash-reduced': undefined,
      'history-incomplete': undefined,
      'history-error': undefined,
      'watched-stop': undefined,
      'watch-disconnect': undefined,
      'watch-probe-fault': undefined,
    }[scenario];
    if (expectedBlocker) expect(result).toMatchObject({ preflightBlockers: expect.arrayContaining([expectedBlocker]) });
    expect(result.snapshot.state.attempts[0]?.result).toMatchObject({ outcome: 'not-sent', code: 'CANCELLED' });
  }
  const calls = fetcher.mock.calls.length;
  expect((await run()).mockWriterInvoked).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(calls);
  if (scenario === 'buying-power-ready' || scenario === 'buying-power-sale-blocked')
    await checkBuyForSale(f, fetcher, scenario === 'buying-power-sale-blocked', () => {
      now = Date.now();
      regular.endTime = iso(Math.min(now + 10_000, midnight + 86_400_000));
    });
  // The client socket can close before PostgreSQL removes the backend from pg_stat_activity.
  await expect
    .poll(async () => {
      const clients = await otherDb.db.$client.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'hth-order-stop-watch'",
      );
      return clients.rows;
    })
    .toEqual([]);
});

async function checkBuyForSale(
  f: Awaited<ReturnType<typeof fixture>>,
  market: (url: string, init: RequestInit) => Promise<Response>,
  blocked: boolean,
  refreshMarket: () => void,
) {
  const paused = await other.record(f.accountId, command(await other.read(f.accountId), { kind: 'pause' }));
  const orderedAt = paused.snapshot.state.attempts[0]!.claimedAt;
  const order = {
    orderId: 'mock-guard-order',
    symbol: '005930',
    side: 'BUY',
    orderType: 'LIMIT',
    timeInForce: 'DAY',
    status: 'FILLED',
    quantity: '5',
    price: '70000',
    currency: 'KRW',
    orderedAt,
    execution: {
      filledQuantity: '5',
      averageFilledPrice: '70000',
      filledAmount: '350000',
      commission: '100',
      tax: '0',
      filledAt: orderedAt,
      settlementDate: null,
    },
  };
  const sales: (typeof order)[] = [];
  let held = '7',
    sellable = '7',
    otherOrder = false;
  let posts = 0,
    saleChecks = 0,
    dispatching = false;
  const broker = {
    clientId: 'fake',
    clientSecret: 'fake',
    fetch: async (url: string, init: RequestInit) => {
      const target = new URL(url);
      switch (target.pathname) {
        case '/oauth2/token':
          return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
        case '/api/v1/holdings':
          return json({
            result: {
              items: [
                {
                  symbol: '005930',
                  name: 'mock',
                  marketCountry: 'KR',
                  currency: 'KRW',
                  quantity: held,
                  lastPrice: '70000',
                  averagePurchasePrice: '70000',
                },
              ],
            },
          });
        case '/api/v1/orders':
          if (init.method === 'POST') {
            posts++;
            const body = JSON.parse(String(init.body));
            expect(body).toMatchObject({ side: 'SELL', quantity: '5' });
            return json({ result: { orderId: 'mock-sale', clientOrderId: body.clientOrderId } });
          }
          if (dispatching && target.searchParams.get('status') === 'CLOSED' && ++saleChecks === 2 && blocked)
            otherOrder = true;
          return json({
            result: {
              orders:
                target.searchParams.get('status') === 'OPEN'
                  ? []
                  : [order, ...sales, ...(otherOrder ? [{ ...order, orderId: 'manual' }] : [])],
              hasNext: false,
              nextCursor: null,
            },
          });
        case '/api/v1/sellable-quantity':
          return json({ result: { sellableQuantity: sellable } });
        case '/api/v1/orders/mock-sale':
          return json({ result: sales[0] });
        case '/api/v1/orders/mock-guard-order':
          return json({ result: order });
        default:
          return market(url, init);
      }
    },
  };
  const session = createTossOrderMockSession(broker);
  const check = () => reviewMockBuyForSale(other, session, f.accountId);
  expect(await check()).toMatchObject({ status: 'unverified', quantity: null });
  const detail = await collectMockOrderRecoveryDetail(other, session, {
    accountId: f.accountId,
    attemptId: f.attemptId,
    operationId: randomUUID(),
    expectedVersion: paused.snapshot.version,
    expectedStateHash: paused.snapshot.stateHash,
  });
  if (detail.event.data.kind !== 'recovery-detail' || detail.event.data.evidence.outcome !== 'observed')
    throw new Error('FIXTURE_DETAIL_MISSING');
  const observed = await other.record(
    f.accountId,
    command(detail.snapshot, {
      kind: 'observe-fill',
      attemptId: f.attemptId,
      observation: detail.event.data.evidence.observation,
    }),
  );
  expect(await check()).toMatchObject({ status: 'unverified', quantity: null });
  const applied = await other.record(
    f.accountId,
    command(observed.snapshot, {
      kind: 'apply-fill',
      attemptId: f.attemptId,
      observationSequence: 1,
    }),
  );
  expect(await check()).toEqual({ status: 'matched', quantity: '5', executionEnabled: false, canResume: false });
  held = '8';
  expect(await check()).toMatchObject({ status: 'unverified', quantity: null });
  held = '7';
  sellable = '4';
  expect(await check()).toMatchObject({ status: 'unverified', quantity: null });
  sellable = '7';
  otherOrder = true;
  expect(await check()).toMatchObject({ status: 'unverified', quantity: null });
  expect((await other.read(f.accountId)).stateHash).toEqual(applied.snapshot.stateHash);
  otherOrder = false;
  const sale = {
    ...f.intent,
    intentId: randomUUID(),
    signalId: randomUUID(),
    request: {
      ...f.intent.request,
      side: 'SELL' as const,
      clientOrderId: randomUUID(),
    },
  };
  await store.record(f.accountId, command(applied.snapshot, { kind: 'intent', intent: sale }));
  const ownerId = randomUUID();
  const opened = await openMockSale(store, session, f.accountId, sale.intentId, ownerId);
  const claim = command(opened.snapshot, {
    kind: 'attempt',
    intentId: sale.intentId,
    intentHash: contentHash(sale),
    attemptId: randomUUID(),
    ownerId,
    epoch: opened.snapshot.state.epoch,
  });
  const options = {
    store,
    broker,
    accountId: f.accountId,
    claim,
    resultOperationId: randomUUID(),
    marketPreflight: { policy: preflightInputs(f, Date.now()).policy },
  };
  refreshMarket();
  dispatching = true;
  const result = await dispatchStopWatchedMockOrderOnce(options);
  expect(result, JSON.stringify('preflightBlockers' in result ? result.preflightBlockers : [])).toMatchObject({
    mockWriterInvoked: true,
  });
  expect(posts).toBe(blocked ? 0 : 1);
  expect(result.snapshot.state.attempts[1]?.result?.outcome).toBe(blocked ? 'not-sent' : 'acknowledged');
  expect(result.snapshot.state.paused).toBe(blocked);
  expect((await dispatchStopWatchedMockOrderOnce({ ...options, store: other })).mockWriterInvoked).toBe(false);
  expect(posts).toBe(blocked ? 0 : 1);
  expect(result.snapshot.state.attempts[0]?.fills?.appliedTotals.quantity).toBe('5');
  const roundTrip = () => reviewMockRoundTrip(other, session, f.accountId);
  expect(await roundTrip()).toMatchObject({ status: 'unverified', quantity: null });
  if (blocked) return;
  const stopped = await other.record(f.accountId, command(result.snapshot, { kind: 'pause' }));
  const saleAttempt = stopped.snapshot.state.attempts[1]!;
  sales.push({
    ...order,
    orderId: 'mock-sale',
    side: 'SELL',
    orderedAt: saleAttempt.claimedAt,
    execution: { ...order.execution, filledAt: saleAttempt.claimedAt },
  });
  held = '2';
  const final = await collectMockOrderRecoveryDetail(other, session, {
    accountId: f.accountId,
    attemptId: saleAttempt.attemptId,
    operationId: randomUUID(),
    expectedVersion: stopped.snapshot.version,
    expectedStateHash: stopped.snapshot.stateHash,
  });
  if (final.event.data.kind !== 'recovery-detail' || final.event.data.evidence.outcome !== 'observed')
    throw new Error('FIXTURE_DETAIL_MISSING');
  const observedSale = await other.record(
    f.accountId,
    command(final.snapshot, {
      kind: 'observe-fill',
      attemptId: saleAttempt.attemptId,
      observation: final.event.data.evidence.observation,
    }),
  );
  expect(await roundTrip()).toMatchObject({ status: 'unverified', quantity: null });
  const booked = await other.record(
    f.accountId,
    command(observedSale.snapshot, {
      kind: 'apply-fill',
      attemptId: saleAttempt.attemptId,
      observationSequence: 1,
    }),
  );
  expect(await roundTrip()).toEqual({ status: 'matched', quantity: '0', executionEnabled: false, canResume: false });
  held = '1';
  expect(await roundTrip()).toMatchObject({ status: 'unverified', quantity: null });
  expect((await other.read(f.accountId)).stateHash).toBe(booked.snapshot.stateHash);
}

it.skipIf(!enabled)('계좌별 DB 정지 알림은 구독 중인 해당 전송에만 전달된다', async () => {
  const f = await fixture(true),
    unrelated = await fixture(true);
  await store.watchStop(f.accountId, async ({ signal }) => {
    await other.record(unrelated.accountId, command(await other.read(unrelated.accountId), { kind: 'pause' }));
    expect(signal.aborted).toBe(false);
    await Promise.all([
      once(signal, 'abort', { signal: AbortSignal.timeout(2000) }),
      other.record(f.accountId, command(await other.read(f.accountId), { kind: 'pause' })),
    ]);
    expect(signal.aborted).toBe(true);
  });
});

it
  .skipIf(!enabled)
  .each(
    (['KR', 'US'] as const).flatMap((market) =>
      (['release-remainder', 'stop-before-post', 'response-lost'] as const).map((scenario) => ({ market, scenario })),
    ),
  )('국내·미국 주문 통합 리허설 $market / $scenario', async ({ market, scenario }) => {
  const kr = market === 'KR';
  const f = await fixture(true, undefined, market);
  const { instrument, limitPrice, quantity } = f.intent.request;
  const currency = kr ? 'KRW' : 'USD';
  const maximum = kr ? '351000' : '501';
  const amount = kr ? '140000' : '200';
  const commission = kr ? '7' : '0.35';
  const expectedCash = kr ? { KRW: '259993', USD: '0' } : { KRW: '400000', USD: '599.65' };
  const expectedRelease = kr ? '210993' : '300.65';
  const before = await store.read(f.accountId);
  const at = Date.parse(before.journal.at(-1)!.at);
  const day = marketTradingDate(at, market);
  const iso = (value: number) => new Date(value).toISOString();
  const timeOnDay = (offset: number, fallback: number) =>
    marketTradingDate(at + offset, market) === day ? at + offset : fallback;
  const regular = { startTime: iso(timeOnDay(-2000, at)), endTime: iso(timeOnDay(2000, at + 1)) };
  const baseDay = Date.parse(`${day}T00:00:00Z`);
  const calendarDay = (date: string, session: typeof regular | null) =>
    kr
      ? { date, integrated: session ? { preMarket: null, regularMarket: session, afterMarket: null } : null }
      : { date, dayMarket: null, preMarket: null, regularMarket: session, afterMarket: null };

  let marketReads = 0;
  let posts = 0;
  let orderedAt: string | null = null;
  let canceledAt: string | null = null;
  const orderId = `rehearsal-${f.attemptId}`;
  const broker = {
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe('https://toss-writer.invalid');
      if (target.pathname === '/oauth2/token')
        return json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
      if (target.pathname === '/api/v1/buying-power') return json({ result: { currency, cashBuyingPower: maximum } });
      if (target.pathname === '/api/v1/orders' && init.method === 'GET')
        return json({ result: { orders: [], hasNext: false, nextCursor: null } });
      if (target.pathname === '/api/v1/orders') {
        expect(init.method).toBe('POST');
        posts++;
        expect(JSON.parse(String(init.body))).toMatchObject({
          symbol: instrument.symbol,
          price: limitPrice,
          quantity,
          clientOrderId: f.intent.request.clientOrderId,
        });
        const persisted = await other.read(f.accountId);
        expect(persisted.state.attempts[0]).toMatchObject({ attemptId: f.attemptId, result: null });
        orderedAt = persisted.state.attempts[0]!.claimedAt;
        if (scenario === 'response-lost') throw new Error('FIXTURE_ACK_RESPONSE_LOST');
        return json({ result: { orderId, clientOrderId: f.intent.request.clientOrderId } });
      }
      expect(init.method).toBe('GET');
      if (target.pathname === `/api/v1/market-calendar/${market}`) {
        expect(target.searchParams.get('date')).toBe(day);
        return json({
          result: {
            today: calendarDay(day, regular),
            previousBusinessDay: calendarDay(iso(baseDay - 86400000).slice(0, 10), null),
            nextBusinessDay: calendarDay(iso(baseDay + 86400000).slice(0, 10), null),
          },
        });
      }
      if (target.pathname === '/api/v1/prices') {
        expect(target.searchParams.get('symbols')).toBe(instrument.symbol);
        return json({ result: [{ symbol: instrument.symbol, currency, lastPrice: limitPrice, timestamp: iso(at) }] });
      }
      if (target.pathname === '/api/v1/stocks') {
        marketReads++;
        expect(target.searchParams.get('symbols')).toBe(instrument.symbol);
        if (marketReads === 2 && scenario === 'stop-before-post')
          await other.record(f.accountId, command(await other.read(f.accountId), { kind: 'pause' }));
        return json({
          result: [
            {
              ...stockFixture,
              symbol: instrument.symbol,
              currency,
              market: kr ? 'KOSPI' : 'NASDAQ',
              koreanMarketDetail: kr ? stockFixture.koreanMarketDetail : null,
            },
          ],
        });
      }
      expect(target.pathname).toBe(`/api/v1/orders/${orderId}`);
      expect(orderedAt).not.toBeNull();
      return json({
        result: {
          orderId,
          symbol: instrument.symbol,
          side: 'BUY',
          orderType: 'LIMIT',
          timeInForce: 'DAY',
          price: limitPrice,
          quantity,
          currency,
          orderedAt,
          status: canceledAt ? 'CANCELED' : 'PARTIAL_FILLED',
          canceledAt,
          execution: {
            filledQuantity: '2',
            averageFilledPrice: limitPrice,
            filledAmount: amount,
            commission,
            tax: '0',
            filledAt: orderedAt,
            settlementDate: null,
          },
        },
      });
    }),
  };
  const dispatchOptions = {
    ...f.options,
    broker,
    marketPreflight: {
      policy: { accountId: f.accountId, instrument, currency, maxOrderAmount: maximum, maxQuoteAgeMs: 5000 },
      now: () => at,
    },
  };
  const first = await dispatchStopWatchedMockOrderOnce(dispatchOptions);
  expect(marketReads).toBe(2);
  expect(posts).toBe(scenario === 'stop-before-post' ? 0 : 1);
  const recovered = await other.read(f.accountId);
  const ioCount = broker.fetch.mock.calls.length;
  const replay = await dispatchStopWatchedMockOrderOnce({ ...dispatchOptions, store: other });
  expect(replay.mockWriterInvoked).toBe(false);
  expect(broker.fetch).toHaveBeenCalledTimes(ioCount);
  expect(replay.snapshot.stateHash).toBe(first.snapshot.stateHash);
  expect(recovered.state.resources?.reservation).toEqual(before.state.resources?.reservation);

  const release = { kind: 'resource-release', intentId: f.intent.intentId, reason: 'not-sent' } as const;
  if (scenario === 'stop-before-post') {
    expect(recovered.state.attempts[0]?.result?.outcome).toBe('not-sent');
    const cleared = await other.record(f.accountId, command(recovered, release));
    expect(cleared.snapshot.state.resources).toMatchObject({
      reservation: null,
      balances: before.state.resources?.balances,
    });
    return;
  }
  const paused = await other.record(f.accountId, command(recovered, { kind: 'pause' }));
  if (scenario === 'response-lost') {
    expect(await readMockOrderRecoveryStatus(other, { accountId: f.accountId, attemptId: f.attemptId })).toMatchObject({
      basis: 'unknown',
      nextStep: 'provider-correlation-required',
      reservationHeld: true,
      canResend: false,
    });
    await expect(other.record(f.accountId, command(paused.snapshot, release))).rejects.toThrow(
      'ORDER_ATTEMPT_RESOURCE_RELEASE_BLOCKED',
    );
    expect((await other.read(f.accountId)).stateHash).toBe(paused.snapshot.stateHash);
    return;
  }

  const detailSession = createTossOrderMockSession(broker);
  const lookup = async (checkpoint: typeof paused.snapshot) => {
    const detail = await collectMockOrderRecoveryDetail(other, detailSession, {
      accountId: f.accountId,
      attemptId: f.attemptId,
      operationId: randomUUID(),
      expectedVersion: checkpoint.version,
      expectedStateHash: checkpoint.stateHash,
    });
    if (detail.event.data.kind !== 'recovery-detail' || detail.event.data.evidence.outcome !== 'observed')
      throw new Error('FIXTURE_DETAIL_MISSING');
    return { snapshot: detail.snapshot, observation: detail.event.data.evidence.observation };
  };
  const partial = await lookup(paused.snapshot);
  const observed = await other.record(
    f.accountId,
    command(partial.snapshot, { kind: 'observe-fill', attemptId: f.attemptId, observation: partial.observation }),
  );
  const applied = await other.record(
    f.accountId,
    command(observed.snapshot, { kind: 'apply-fill', attemptId: f.attemptId, observationSequence: 1 }),
  );
  expect(applied.snapshot.state.resources?.balances.cash).toEqual(expectedCash);
  canceledAt = applied.event.at;
  const canceled = await lookup(applied.snapshot);
  const final = await other.record(
    f.accountId,
    command(canceled.snapshot, {
      kind: 'resource-final',
      attemptId: f.attemptId,
      closedAt: canceledAt,
      observation: canceled.observation,
    }),
  );
  const booked = await other.record(
    f.accountId,
    command(final.snapshot, { kind: 'apply-fill', attemptId: f.attemptId, observationSequence: 2 }),
  );
  const releaseCanceled = { ...release, reason: 'canceled' } as const;
  await expect(other.record(f.accountId, command(booked.snapshot, releaseCanceled))).rejects.toThrow(
    'ORDER_ATTEMPT_RESOURCE_RELEASE_BLOCKED',
  );
  const reconciled = await other.record(
    f.accountId,
    command(booked.snapshot, {
      kind: 'resource-observe',
      observation: {
        scopeHash: before.context.scopeHash,
        observedAt: booked.event.at,
        cash: expectedCash,
        holdings: [{ instrument, quantity: '2' }],
      },
    }),
  );
  const cleared = await other.record(f.accountId, command(reconciled.snapshot, releaseCanceled));
  expect(cleared.snapshot.state.resources).toMatchObject({
    reservation: null,
    releases: [{ reason: 'canceled', cash: expectedRelease, quantity: '3' }],
    balances: { cash: expectedCash, managed: [{ instrument, quantity: '2' }] },
  });
  expect(posts).toBe(1);
});
