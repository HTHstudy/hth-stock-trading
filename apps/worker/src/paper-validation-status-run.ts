import { fileURLToPath } from 'node:url';
import { paperModeSchema } from '@hth/contracts';
import { createPaperValidationStatus } from './paper-validation-status.js';

async function main() {
  const reservations = process.argv.length === 3 && process.argv[2] === '--reservations';
  if ((!reservations && process.argv.length !== 2) || !paperModeSchema.safeParse(process.env.TRADING_MODE).success)
    throw new Error('PAPER_VALIDATION_STATUS_CONFIGURATION_INVALID');
  const reader = createPaperValidationStatus(
    fileURLToPath(new URL('../../../.local-data/paper-validation-runs', import.meta.url)),
  );
  if (reservations) {
    const { availability, limited, rejectedCount, retiredCount, unresolvedCount, rejectionCounts, runs } =
      await reader.checkReservations();
    console.info(
      JSON.stringify({
        service: 'paper-reservation-audit',
        availability,
        limited,
        rejectedCount,
        retiredCount,
        unresolvedCount,
        rejectionCounts,
        awaitingResultCount: runs.filter((run) => run.state === 'awaiting-result').length,
        processLivenessChecked: false,
        ledgerReviewRecomputed: false,
        executionEnabled: false,
        canResume: false,
      }),
    );
    if (availability === 'unavailable') process.exitCode = 1;
    return;
  }
  const status = await reader.list();
  console.info(JSON.stringify(status));
  if (status.availability === 'unavailable') process.exitCode = 1;
}
main().catch(() => {
  console.error(
    JSON.stringify({
      service: 'paper-validation-status',
      code: 'PAPER_VALIDATION_STATUS_CONFIGURATION_INVALID',
      executionEnabled: false,
      canResume: false,
    }),
  );
  process.exitCode = 1;
});
