import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { BrokerError } from '@hth/broker';
import { createTossReadonlyBroker } from '@hth/broker/toss';
import { paperModeSchema } from '@hth/contracts';
import { createDatabase } from '@hth/database';
import { inspectReadonlyOrderInputs, parseReadonlyOrderScenario } from './order-readonly-check.js';
import { reviewOrderOpening } from './order-opening-review.js';
import { parseReadonlyConnectionConfig, parseReadonlySymbols } from './readonly-config.js';

const service = 'order-readonly-check';
async function main() {
  if (!paperModeSchema.safeParse(process.env.TRADING_MODE).success) throw new Error('TRADING_MODE_INVALID');
  const { values, tokens } = parseArgs({
    options: {
      check: { type: 'boolean' },
      opening: { type: 'boolean' },
      symbols: { type: 'string' },
      side: { type: 'string' },
      quantity: { type: 'string' },
      'limit-price': { type: 'string' },
      'max-order-amount': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  if (!tokens.length) {
    console.info(JSON.stringify({ service, state: 'preview', executionEnabled: false }));
    return;
  }
  const names = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []));
  if (
    names.length !== tokens.length ||
    new Set(names).size !== names.length ||
    ![2, 6].includes(tokens.length) ||
    !values.check ||
    (values.opening ? names.length !== 2 : !values.symbols)
  )
    throw new Error('INVALID_OPTIONS');
  const targets = values.opening ? [] : parseReadonlySymbols(values.symbols);
  if (targets.length > 2 || new Set(targets.map(({ market }) => market)).size !== targets.length)
    throw new Error('INVALID_OPTIONS');

  if (tokens.length === 6 && targets.length !== 1) throw new Error('INVALID_OPTIONS');
  const scenario =
    tokens.length === 6
      ? parseReadonlyOrderScenario(targets[0]!, {
          side: values.side,
          quantity: values.quantity,
          limitPrice: values['limit-price'],
          maxOrderAmount: values['max-order-amount'],
        })
      : undefined;

  const config = parseReadonlyConnectionConfig(process.env);
  const database = createDatabase(config.DATABASE_URL);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const timeout = setTimeout(stop, 45_000);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const key = createHash('sha256').update(config.TOSS_CLIENT_ID).digest().readInt32BE(0);
    const summary = await database.withBrokerLease(key, async (leaseSignal) => {
      const lifetime = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, leaseSignal, shutdown.signal]);
      try {
        signal.throwIfAborted();
        const broker = createTossReadonlyBroker({
          clientId: config.TOSS_CLIENT_ID,
          clientSecret: config.TOSS_CLIENT_SECRET,
          signal,
        });
        return values.opening
          ? await reviewOrderOpening(broker, signal)
          : await inspectReadonlyOrderInputs(broker, targets, signal, Date.now, scenario);
      } finally {
        lifetime.abort();
      }
    });
    shutdown.signal.throwIfAborted();
    console.info(JSON.stringify({ service, state: 'observed', checkedAt: new Date().toISOString(), ...summary }));
  } finally {
    shutdown.abort();
    clearTimeout(timeout);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await database.close();
  }
}

main().catch((error: unknown) => {
  const known = [
    'TRADING_MODE_INVALID',
    'INVALID_OPTIONS',
    'ORDER_READONLY_SCENARIO_INVALID',
    'READONLY_SYMBOLS_INVALID',
    'READONLY_CONFIGURATION_INVALID',
    'ACCOUNT_SELECTION_REQUIRED',
    'BROKER_LEASE_BUSY',
    'BROKER_LEASE_LOST',
  ];
  const code =
    error instanceof BrokerError
      ? error.code
      : error instanceof Error && known.includes(error.message)
        ? error.message
        : 'ORDER_READONLY_CHECK_FAILED';
  console.error(JSON.stringify({ service, code, executionEnabled: false }));
  process.exitCode = 1;
});
