import type { PlayerScore, PlayerStats } from '../shared';
import type { Archetype } from './archetypes';

type Risk = NonNullable<PlayerScore['deathRisk']>;
const MIN_DURATION_MS = 20 * 60_000;

/** This is a frequency adjustment, never a finding of intent or a lost fight. */
export function deathRisk(stats: PlayerStats, durationMs: number, archetype?: Archetype): Risk | undefined {
  const { deaths, missingKda } = stats;
  if (missingKda?.includes('deaths') || !Number.isSafeInteger(deaths) || deaths < 0 ||
      !Number.isFinite(durationMs) || durationMs <= 0) return;
  const frontline = archetype === 'tank_frontline' || archetype === 'engage_tank' || archetype === 'utility_tank_jungle';
  const threshold = frontline ? 3.5 : 3;
  const rate = deaths * 600_000 / Math.max(durationMs, MIN_DURATION_MS);
  if (rate <= threshold) return;
  return { rate, threshold, shortGame: durationMs < MIN_DURATION_MS, limited: rate >= threshold + 1 };
}

/** Raw units before team normalization. Bound the extra cost as ordinary KDA
 * and survival already capture part of it. */
export function deathCost(risk: Risk): number {
  const excess = risk.rate - risk.threshold;
  return Math.min(.35, .04 * excess + .03 * excess ** 2);
}

/** A player's positive transfers taper to +15 per teammate. Their average
 * can then never clear 115 automatically. Losses are never capped by this rule. */
export function gainAllowance(risk?: Risk) {
  return risk ? Math.max(0, 1 - (risk.rate - risk.threshold)) : 1;
}
