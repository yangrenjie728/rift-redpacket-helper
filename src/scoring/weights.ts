import type { AppConfig, CalibrationMetric, Role } from '../shared';
import type { Archetype } from './archetypes';

export type ScoringMetricKey =
  | 'goldDiff'
  | 'xpDiff'
  | 'turretDamage'
  | 'damageTakenShare'
  | 'epicMonsterParticipation'
  | 'killParticipation'
  | 'damagePerGold'
  | 'damageToChampions'
  | 'damageShare'
  | 'survival'
  | 'visionScore'
  | 'crowdControlSeconds'
  | 'allySupport'
  | 'kda';

export type RoleWeightTable = Record<Role, Partial<Record<ScoringMetricKey, number>>>;

/**
 * PRD 4.1 五路默认权重模板（支持 T07 前 10 场校准微调覆盖）。
 * - 上单：对位经济/经验、推塔、承伤，低参团单带不吃亏
 * - 打野：史诗野怪控制、参团、视野与控制，弱化纯伤害
 * - 中单：对位压制、参团支援、伤害经济转化
 * - ADC：伤害占比、伤害经济比、存活与推塔
 * - 辅助：视野、控制、参团、治疗护盾，剥离输出权重
 */
export const DEFAULT_ROLE_WEIGHTS: RoleWeightTable = {
  TOP: {
    goldDiff: 0.25,
    xpDiff: 0.15,
    turretDamage: 0.22,
    damageTakenShare: 0.2,
    kda: 0.18,
  },
  JUNGLE: {
    epicMonsterParticipation: 0.32,
    killParticipation: 0.28,
    visionScore: 0.14,
    crowdControlSeconds: 0.12,
    kda: 0.14,
  },
  MIDDLE: {
    goldDiff: 0.2,
    killParticipation: 0.26,
    damagePerGold: 0.22,
    damageToChampions: 0.16,
    kda: 0.16,
  },
  BOTTOM: {
    damageShare: 0.3,
    damagePerGold: 0.24,
    survival: 0.18,
    turretDamage: 0.14,
    kda: 0.14,
  },
  UTILITY: {
    visionScore: 0.3,
    crowdControlSeconds: 0.24,
    killParticipation: 0.24,
    allySupport: 0.14,
    survival: 0.08,
  },
};

export function resolveRoleWeights(
  custom?: AppConfig['roleWeights'],
): Record<Role, Record<string, number>> {
  const result = {} as Record<Role, Record<string, number>>;
  for (const role of Object.keys(DEFAULT_ROLE_WEIGHTS) as Role[]) {
    const base = { ...(DEFAULT_ROLE_WEIGHTS[role] as Record<string, number>) };
    const override = custom?.[role];
    if (override) {
      for (const [metric, weight] of Object.entries(override)) {
        if (typeof weight === 'number' && Number.isFinite(weight) && weight >= 0) {
          base[metric] = weight;
        }
      }
    }
    result[role] = base;
  }
  return result;
}

/** V2 budgets include missing observations. The two output measures share a single
 * budget: even with the carry specialty their combined weight stays under 47%. */
export type V2Weights = Partial<Record<CalibrationMetric, number>>;
export const SPECIALTY_WEIGHT = 0.28;

export const CORE_WEIGHTS: Record<Role, V2Weights> = {
  TOP: { participation: .13, kda: .23, survival: .20, tower: .14, goldRate: .18,
    laneGold: .055, laneXp: .045, earlyParticipation: .02 },
  JUNGLE: { participation: .23, kda: .19, survival: .16, epic: .15, objectiveDamage: .12,
    vision: .10, earlyParticipation: .05 },
  MIDDLE: { participation: .19, kda: .21, survival: .18, damageShare: .13, damageEfficiency: .13,
    laneGold: .055, laneXp: .045, earlyParticipation: .06 },
  BOTTOM: { participation: .13, kda: .20, survival: .21, damageShare: .17, damageEfficiency: .16,
    tower: .065, laneGold: .035, laneXp: .03 },
  UTILITY: { participation: .27, kda: .21, survival: .19, vision: .19, wardsKilled: .045,
    controlWards: .045, earlyParticipation: .05 },
};

// The same-frame lane comparison replaces part of the original core.
// No extra budget for farming on top of end-of-game damage or gold.
export const LANING_WEIGHTS: Partial<Record<Role, { core: V2Weights; lead: number }>> = {
  TOP: { core: { ...CORE_WEIGHTS.TOP, goldRate: .11 }, lead: .07 },
  MIDDLE: { core: { ...CORE_WEIGHTS.MIDDLE, damageShare: .10, damageEfficiency: .09 }, lead: .07 },
  BOTTOM: { core: { ...CORE_WEIGHTS.BOTTOM, damageShare: .12, damageEfficiency: .08 }, lead: .13 },
};

export const SPECIALTY_WEIGHTS: Record<Archetype, V2Weights> = {
  engage_tank: { cc: .57, durability: .27, mitigated: .10, takenShare: .06 },
  enchanter: { allyProtection: .84, cc: .16 },
  // A damage support still carries vision and teamfight duties. Both correlated
  // damage signals together use 35% of the 28% specialty budget (9.8% overall).
  mage_carry: { damageShare: .20, damageEfficiency: .15, cc: .25, vision: .20, participation: .20 },
  tank_frontline: { durability: .48, mitigated: .20, takenShare: .12, cc: .20 },
  split_fighter: { tower: .48, goldRate: .26, damageEfficiency: .26 },
  ranged_specialist: { tower: .30, damageEfficiency: .46, cc: .24 },
  carry_jungle: { objectiveDamage: .36, damageShare: .29, damageEfficiency: .35 },
  utility_tank_jungle: { cc: .42, durability: .36, mitigated: .13, takenShare: .09 },
  control_mage: { damageShare: .35, damageEfficiency: .35, cc: .30 },
  assassin_roam: { earlyParticipation: .20, participation: .20, damageEfficiency: .30, kda: .30 },
  utility_mid: { participation: .35, cc: .42, vision: .23 },
  marksman_carry: { damageShare: .40, damageEfficiency: .40, tower: .20 },
  utility_marksman: { damageShare: .35, damageEfficiency: .30, tower: .20, cc: .15 },
};
