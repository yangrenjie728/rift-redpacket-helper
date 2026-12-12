import { z } from 'zod';
import { ROLES } from './match';
import type { ScoringVersion } from './settlement';

export const CALIBRATION_METRICS = [
  'participation', 'earlyParticipation', 'kda', 'survival', 'damageShare', 'damageEfficiency',
  'tower', 'goldRate', 'laneGold', 'laneXp', 'vision', 'wardsKilled', 'controlWards', 'cc',
  'healing', 'shielding', 'allyProtection', 'durability', 'mitigated', 'takenShare', 'epic', 'objectiveDamage',
] as const;
export type CalibrationMetric = (typeof CALIBRATION_METRICS)[number];

const RoleCalibrationSchema = z.partialRecord(z.enum(ROLES), z.object({
  offset: z.number().min(-0.12).max(0.12).optional(),
  scale: z.number().min(0.85).max(1.15).optional(),
  baselines: z.partialRecord(z.enum(CALIBRATION_METRICS), z.number().min(0.85).max(1.15)).optional(),
}).strict().refine(
  ({ offset, scale, baselines }) =>
    Boolean(offset) || (scale !== undefined && scale !== 1) ||
    Object.values(baselines ?? {}).some((value) => value !== 1),
  { message: '分路校准至少需要一项有效调整' },
)).refine((value) => Object.keys(value).length > 0, { message: '分路校准不能为空' });


const yuanSchema = z.number().int().min(0);
const defaultAmounts = {
  lightYuan: 2,
  heavyYuan: 5,
  atonementYuan: 5,
  consolationPerPlayerYuan: 1,
};

export const NightAmountsSchema = z.object({
  lightYuan: yuanSchema.default(defaultAmounts.lightYuan),
  heavyYuan: yuanSchema.default(defaultAmounts.heavyYuan),
  atonementYuan: yuanSchema.default(defaultAmounts.atonementYuan),
  consolationPerPlayerYuan: yuanSchema.default(defaultAmounts.consolationPerPlayerYuan),
}).strict().refine(
  ({ lightYuan, heavyYuan }) => heavyYuan >= lightYuan,
  { path: ['heavyYuan'], message: '重度金额不能低于微躺金额' },
);

const KookConfigSchema = z.object({
  botToken: z.string().trim().min(1),
  channelId: z.string().regex(/^\d+$/),
  userIdsByPlayerId: z.record(z.string().min(1), z.string().regex(/^\d+$/)).prefault({}),
}).strict();

const RoleWeightsSchema = z.record(
  z.enum(ROLES),
  z.record(z.string().min(1), z.number().nonnegative()),
);

export const AppConfigSchema = z.object({
  amounts: NightAmountsSchema.prefault({}),
  features: z.object({
    // Accept saved preferences from older desktop versions, then drop the retired switch.
    mvpExemption: z.boolean().optional(),
    highlightImmunity: z.boolean().default(true),
    losingStreakFuse: z.boolean().default(true),
  }).strict().transform(({ highlightImmunity, losingStreakFuse }) => ({
    highlightImmunity, losingStreakFuse,
  })).prefault({}),
  copyToClipboard: z.boolean().default(true),
  kook: KookConfigSchema.optional(),
  roleWeights: RoleWeightsSchema.optional(),
  scoringVersion: z.enum(['v1', 'v2']).default('v2'),
  roleCalibration: RoleCalibrationSchema.optional(),
}).strict();

export type NightAmounts = z.infer<typeof NightAmountsSchema>;
export type AppConfig = Omit<z.infer<typeof AppConfigSchema>, 'scoringVersion'> & {
  scoringVersion?: ScoringVersion;
};
