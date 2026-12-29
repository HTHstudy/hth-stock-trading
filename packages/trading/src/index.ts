export { assessCandle } from './market-data/candles.js';
export { prepareStrategyData, assessMarketData } from './market-data/readiness.js';
export { marketDataPolicy, marketDate as marketTradingDate, validMarketDay } from './market-data/policy.js';
export { historicalDates, buildHistoricalDataset } from './market-data/historical.js';
export type { StrategyDataInput, MarketDataInput } from './market-data/readiness.js';
export type { CandleAssessment, DataBlocker } from './market-data/policy.js';

export type { Strategy, StrategyContext, StrategySignal } from './strategy/types.js';
export { firstRoundLoss } from './execution/order-attempt.js';
export { movingAverageCross } from './strategy/moving-average.js';
export { runBacktest } from './backtest/engine.js';
export type { BacktestReport, BacktestSignal, BacktestFill, EquityPoint, ClosedTrade } from './backtest/engine.js';
export { evaluatePaperRisk, isPaperRiskCurrent } from './risk/evaluate.js';
export type { RiskDecision } from './risk/evaluate.js';
export { initialPaperControl, stopPaperControl } from './risk/control.js';
export { settlePaperFill } from './execution/paper-fill.js';
export type { PaperCostBasis, PaperFillInput } from './execution/paper-fill.js';
export { observePaperLedger } from './execution/paper-observation.js';
export { reviewPaperTradingDay } from './execution/paper-observation.js';
export { paperSessionState } from './market-data/paper-session.js';
export {
  paperPortfolios,
  paperPositionValue,
  paperEquityValues,
  paperEquityChange,
} from './execution/paper-portfolio.js';

export {
  calculateRulePrice,
  calculateRuleFee,
  validateExecutionRuleScope,
  krxEquityTickEvidence,
} from './backtest/execution-rules.js';

export { channelBreakout } from './strategy/channel-breakout.js';
export { meanReversion } from './strategy/mean-reversion.js';

export { buyAndHold } from './strategy/buy-and-hold.js';
export { calculateCapitalExposure } from './backtest/capital-exposure.js';

export { reconcileOrderObservations } from './execution/order-reconciliation.js';
export { reviewSyntheticOrderBinding } from './execution/synthetic-order-binding.js';
export {
  initializeSyntheticLedger,
  registerSyntheticLedgerOrder,
  applySyntheticLedgerObservation,
} from './execution/synthetic-ledger.js';
export type { SyntheticLedgerResult } from './execution/synthetic-ledger.js';
export { syntheticLedgerStateIssue } from './execution/synthetic-ledger.js';
export {
  initialOrderAttemptState,
  evolveOrderAttempt,
  orderAttemptAcknowledgedReference,
} from './execution/order-attempt.js';
export type { OrderAttemptState } from './execution/order-attempt.js';

export { requireReconciled as requireReconciledAttemptResources } from './execution/order-attempt-resources.js';
