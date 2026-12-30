import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { createDatabase } from '@hth/database';
import { createOrderAttemptTestStore, migrateTestDatabase, testDatabaseUrl } from '@hth/database/testing';
import { marketTradingDate } from '@hth/trading';
import type { StrategyDataInput } from '@hth/trading';
import type { Currency, Market, MarketDay } from '@hth/contracts';
import { runMockStrategyRoundTrip } from './order-strategy-mock.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
let db: ReturnType<typeof createDatabase>;
let store: ReturnType<typeof createOrderAttemptTestStore>;
beforeAll(async () => {
  if (!enabled) return;
  db = createDatabase(testDatabaseUrl());
  await migrateTestDatabase(db);
  store = createOrderAttemptTestStore(db, testDatabaseUrl());
}, 30000);
afterAll(async () => {
  await db?.close();
});
const iso = (time: number) => new Date(time).toISOString();
const json = (result: unknown) =>
  new Response(JSON.stringify({ result }), { headers: { 'Content-Type': 'application/json' } });

async function fixture(market: Market, scenario: string) {
  const kr = market === 'KR';
  const symbol = kr ? '005930' : 'AAPL';
  const currency: Currency = kr ? 'KRW' : 'USD';
  const instrument = { market, symbol };
  const price = kr ? '70000' : '100';
  const amount = kr ? '350000' : '500';
  const feeBuffer = kr ? '1000' : '1';
  const accountId = randomUUID();
  const day = '2026-03-25';
  const repeat = scenario.startsWith('repeat-');
  await store.initialize({
    accountId,
    source: 'mock-buying-power-v1',
    brokerId: 'toss',
    scopeHash: 'a'.repeat(64),
    ...(repeat ? { repeat: { tradingDate: day, maxDailyLoss: scenario === 'repeat-loss' ? '200' : '1000' } } : {}),
  });
  const policy = {
    accountId,
    instrument,
    currency,
    strategyId: randomUUID(),
    strategyRevision: 1,
    maxOrderAmount: kr ? '351000' : '600',
    feeBuffer,
    maxQuoteAgeMs: 5000,
  };
  const base = Date.parse(kr ? '2026-03-25T09:00:00+09:00' : '2026-03-25T09:30:00-04:00');
  const today: MarketDay = {
    market,
    tradingDate: day,
    sessionsKnown: true,
    sessions: [{ type: 'regular', startsAt: iso(base), endsAt: iso(base + 390 * 60_000) }],
  };
  function frame(index: number): StrategyDataInput {
    const asOf = iso(base + (index + 2) * 60_000);
    const candles = Array.from({ length: index }, (_, i) => {
      const close =
        i === 20 && scenario !== 'hold'
          ? kr
            ? '71000'
            : '101'
          : i === 21 || i === 23
            ? kr
              ? '68000'
              : '98'
            : i === 22
              ? kr
                ? '72000'
                : '102'
              : price;
      return {
        instrument,
        currency,
        interval: '1m' as const,
        timestamp: iso(base + (i + 1) * 60_000),
        tradingDate: day,
        open: close,
        high: close,
        low: close,
        close,
        volume: '1',
        adjusted: false,
        source: 'toss' as const,
        isClosed: false,
      };
    });
    return {
      instrument,
      candles,
      asOf,
      candlesObservedAt: asOf,
      accountAvailable: true,
      accountObservedAt: asOf,
      restricted: false,
      nxtSupported: kr,
      quoteObservedAt: asOf,
      quoteTimestamp: asOf,
      calendarObservedAt: asOf,
      exchangeRate: { validFrom: iso(base), validUntil: iso(base + 390 * 60_000) },
      calendar: {
        today,
        previousBusinessDay: { ...today, tradingDate: '2026-03-24', sessions: [] },
        nextBusinessDay: { ...today, tradingDate: '2026-03-26', sessions: [] },
      },
    };
  }
  const posts: string[] = [];
  const orders: { orderId: string; side: string; orderedAt: string }[] = [];
  let partial = false;
  let external = false;
  let changed = false;
  function order(row: (typeof orders)[number]) {
    const isPartial = partial && row.side === 'BUY';
    return {
      ...row,
      symbol,
      currency,
      orderType: 'LIMIT',
      timeInForce: 'DAY',
      quantity: '5',
      price,
      status: isPartial ? 'PARTIAL_FILLED' : 'FILLED',
      execution: {
        filledQuantity: isPartial ? '2' : '5',
        averageFilledPrice: price,
        filledAmount: isPartial ? (kr ? '140000' : '200') : amount,
        commission: isPartial ? '0' : kr ? '100' : '0.5',
        tax: '0',
        filledAt: row.orderedAt,
        settlementDate: null,
      },
    };
  }
  const broker = {
    clientId: 'fake',
    clientSecret: 'fake',
    fetch: async (url: string, init: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe('https://toss-writer.invalid');
      const now = Date.now();
      const date = marketTradingDate(now, market);
      const calendar = (date: string, regularMarket: { startTime: string; endTime: string } | null) =>
        kr
          ? { date, integrated: regularMarket ? { regularMarket, preMarket: null, afterMarket: null } : null }
          : { date, regularMarket, preMarket: null, afterMarket: null, dayMarket: null };
      switch (target.pathname) {
        case '/oauth2/token':
          return Response.json({ access_token: 'fake-token', token_type: 'Bearer', expires_in: 3600 });
        case '/api/v1/buying-power':
          return json({
            currency,
            cashBuyingPower:
              scenario === 'poor' || (scenario === 'repeat-poor' && orders.length === 2) ? '1' : kr ? '400000' : '501',
          });
        case '/api/v1/holdings':
          return json({
            items: [
              {
                symbol,
                marketCountry: market,
                currency,
                name: 'mock',
                quantity: orders.length % 2 === 1 ? (partial ? '4' : '7') : '2',
                lastPrice: price,
                averagePurchasePrice: price,
              },
            ],
          });
        case '/api/v1/sellable-quantity':
          return json({ sellableQuantity: '7' });
        case '/api/v1/prices':
          return json([{ symbol, currency, lastPrice: price, timestamp: iso(now) }]);
        case '/api/v1/stocks':
          return json([
            {
              symbol,
              currency,
              name: 'mock',
              status: 'ACTIVE',
              market: kr ? 'KOSPI' : 'NASDAQ',
              koreanMarketDetail: kr
                ? { krxTradingSuspended: false, nxtSupported: true, nxtTradingSuspended: false }
                : null,
            },
          ]);
        case '/api/v1/market-calendar/' + market: {
          const midnight = Date.parse(date + 'T00:00:00Z');
          return json({
            today: calendar(date, { startTime: iso(now - 10_000), endTime: iso(now + 10_000) }),
            previousBusinessDay: calendar(iso(midnight - 86400000).slice(0, 10), null),
            nextBusinessDay: calendar(iso(midnight + 86400000).slice(0, 10), null),
          });
        }
        case '/api/v1/orders': {
          if (init.method === 'POST') {
            const body = JSON.parse(String(init.body));
            expect(body).toMatchObject({ price, quantity: '5', symbol });
            posts.push(body.side);
            const attempt = (await store.read(accountId)).state.attempts.at(-1)!;
            const orderId = 'mock-' + posts.length;
            orders.push({ orderId, side: body.side, orderedAt: attempt.claimedAt });
            if (scenario === 'lost' || (scenario === 'repeat-lost' && posts.length === 2))
              throw new Error('FIXTURE_LOST');
            return json({ orderId, clientOrderId: body.clientOrderId });
          }
          const open = target.searchParams.get('status') === 'OPEN';
          const rows = orders.map(order).filter((o) => open === (o.status === 'PARTIAL_FILLED'));
          if (changed && !open && rows.length) rows[0]!.execution.commission = '3';
          if (external && !open) rows.push({ ...order(orders[0]!), orderId: 'manual' });
          return json({ orders: rows, hasNext: false, nextCursor: null });
        }
        default: {
          const row = orders.find((item) => target.pathname === '/api/v1/orders/' + item.orderId);
          if (!row) throw new Error('FIXTURE_ROUTE');
          return json(order(row));
        }
      }
    },
  };
  async function* frames() {
    if (scenario === 'hold') {
      yield frame(21);
      return;
    }
    if (scenario === 'gap') {
      const input = frame(21);
      yield { ...input, candles: input.candles.filter((_, i) => i !== 3) };
      return;
    }
    yield frame(21);
    if (scenario === 'restart') return;
    partial = scenario === 'partial';
    external = scenario === 'external';
    yield frame(21);
    partial = false;
    yield frame(22);
    yield frame(22);
    if (!repeat) return;
    external = scenario === 'repeat-external';
    changed = scenario === 'repeat-changed';
    if (scenario === 'repeat-day') {
      const next = frame(23);
      yield { ...next, calendar: { ...next.calendar!, today: { ...today, tradingDate: '2026-03-26' } } };
      return;
    }
    yield frame(23);
    yield frame(23);
    yield frame(24);
    yield frame(24);
  }
  return { posts, accountId, run: () => runMockStrategyRoundTrip({ store, broker, policy, frames: frames() }) };
}

it.skipIf(!enabled).each(['KR', 'US'] as const)(
  '전략 신호부터 매수·매도·수동 보유 보존까지 %s',
  async (market) => {
    const f = await fixture(market, 'normal');
    expect(await f.run()).toBe('completed');
    expect(await f.run()).toBe('blocked');
    expect(f.posts).toEqual(['BUY', 'SELL']);
    const snapshot = await store.read(f.accountId);
    expect(snapshot.state.paused).toBe(true);
    expect(snapshot.state.attempts.map((a) => a.fills?.appliedTotals.quantity)).toEqual(['5', '5']);
  },
  20000,
);

it.skipIf(!enabled).each(['partial', 'lost', 'external', 'poor', 'hold'])(
  '전략 실행 중 %s',
  async (scenario) => {
    const f = await fixture('KR', scenario);
    expect(await f.run()).toBe(
      scenario === 'partial'
        ? 'completed'
        : scenario === 'poor'
          ? 'insufficient'
          : scenario === 'hold'
            ? 'incomplete'
            : 'blocked',
    );
    expect(f.posts).toEqual(
      scenario === 'poor' || scenario === 'hold' ? [] : scenario === 'partial' ? ['BUY', 'SELL'] : ['BUY'],
    );
    const snapshot = await store.read(f.accountId);
    expect(snapshot.state.paused).toBe(true);
    if (scenario === 'partial')
      expect(snapshot.state.attempts[0]?.fills?.applications.map((a) => a.delta.quantity)).toEqual(['2', '3']);
    if (scenario === 'external') {
      expect(snapshot.journal.at(-1)?.data.kind).toBe('recovery-detail');
      expect(snapshot.state.attempts[0]?.fills).toBeUndefined();
    }
    if (scenario === 'lost') expect(snapshot.state.attempts[0]?.result?.outcome).toBe('unknown');
  },
  20000,
);

it.skipIf(!enabled)(
  '봉 누락과 접수 직후 재시작은 새 주문을 만들지 않는다',
  async () => {
    const gap = await fixture('KR', 'gap');
    expect(await gap.run()).toBe('blocked');
    expect(gap.posts).toEqual([]);
    const restart = await fixture('KR', 'restart');
    expect(await restart.run()).toBe('incomplete');
    expect(await restart.run()).toBe('blocked');
    expect(restart.posts).toEqual(['BUY']);
    expect((await store.read(restart.accountId)).state.paused).toBe(true);
  },
  20000,
);

it.skipIf(!enabled).each(['KR', 'US'] as const)(
  '두 차례 매수·매도와 이전 예약 및 손실 보존 %s',
  async (market) => {
    const f = await fixture(market, 'repeat-normal');
    expect(await f.run()).toBe('completed');
    const snapshot = await store.read(f.accountId);
    expect(snapshot.state.paused).toBe(true);
    expect(f.posts).toEqual(['BUY', 'SELL', 'BUY', 'SELL']);
    expect(snapshot.state.previousRound?.realizedLoss).toBe(market === 'KR' ? '200' : '1');
    expect(snapshot.state.previousRound?.reservation.intentId).toBe(snapshot.state.attempts[0]?.intentId);
    expect(snapshot.state.buyingPowerReservation?.intentId).toBe(snapshot.state.attempts[2]?.intentId);
    expect(new Set(snapshot.state.intents.map((item) => item.intent.signalId)).size).toBe(4);
    expect(await f.run()).toBe('blocked');
    expect(f.posts).toHaveLength(4);
  },
  30000,
);

it.skipIf(!enabled).each([
  ['repeat-loss', 'loss-limit'],
  ['repeat-day', 'blocked'],
  ['repeat-external', 'blocked'],
  ['repeat-changed', 'blocked'],
  ['repeat-poor', 'insufficient'],
  ['repeat-lost', 'blocked'],
] as const)(
  '두 번째 매수를 차단한다 %s',
  async (scenario, expected) => {
    const f = await fixture('KR', scenario);
    expect(await f.run()).toBe(expected);
    expect(f.posts).toEqual(['BUY', 'SELL']);
    const snapshot = await store.read(f.accountId);
    expect(snapshot.state.paused).toBe(true);
    expect(snapshot.state.attempts).toHaveLength(2);
    expect(snapshot.state.buyingPowerReservation?.intentId).toBe(snapshot.state.attempts[0]?.intentId);
    expect(snapshot.state.previousRound).toBeUndefined();
    if (scenario === 'repeat-lost') expect(snapshot.state.attempts[1]?.result?.outcome).toBe('unknown');
  },
  20000,
);
