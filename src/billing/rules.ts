import { championLabel, distinguishPlayer } from '../shared';
import { BREAKTHROUGH_BELOW, RECEIVER_ABOVE, scoreBand } from './bands';
import type {
  AppConfig,
  ArbitrationDecision,
  ArbitrationRequest,
  MatchPlayerRef,
  PlayerScore,
  RedPacketInstruction,
  ScoredMatch,
  VerdictCard,
  VerdictKind,
} from '../shared';

export function compareMvp(a: PlayerScore, b: PlayerScore): number {
  return b.normalizedScore - a.normalizedScore ||
    (b.absoluteScore ?? 50) - (a.absoluteScore ?? 50) ||
    (b.evidenceCoverage ?? 0) - (a.evidenceCoverage ?? 0) || compareId(a, b);
}

function compareId(a: PlayerScore, b: PlayerScore): number {
  return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
}

export function compareCulprit(a: PlayerScore, b: PlayerScore): number {
  return a.normalizedScore - b.normalizedScore ||
    (a.absoluteScore ?? 50) - (b.absoluteScore ?? 50) ||
    (b.evidenceCoverage ?? 0) - (a.evidenceCoverage ?? 0) || compareId(a, b);
}

export const ARBITRATION_TIMEOUT_MS = 300_000;

export interface EvaluateMatchInput {
  matchId: string;
  won: boolean;
  scored: ScoredMatch;
  config: Pick<AppConfig, 'amounts' | 'features'>;
  /** 本局开始前当晚已连续输掉的局数（例如前 2 局连输，本局再输即触发 3 连跪熔断）。 */
  consecutiveLossesBefore: number;
  nowMs?: number;
}

export interface BillingDraft {
  previewOnly?: true;
  matchId: string;
  won: boolean;
  kind: VerdictKind;
  scored: ScoredMatch;
  config: Pick<AppConfig, 'amounts' | 'features'>;
  request: ArbitrationRequest | null;
  deadlineMs: number | null;
  /** 胜局、尽力局、熔断局等无需仲裁时直接锁单。 */
  lockedCard: VerdictCard | null;
  nextConsecutiveLosses: number;
  /** 仅用于内部构造最终卡：败局公审或功过相抵的当事人。 */
  subject: MatchPlayerRef | null;
}

export interface ResolveArbitrationOptions {
  nowMs?: number;
  timedOut?: boolean;
}

const VERDICT_TITLES: Record<VerdictKind, string> = {
  peaceful: '太平局 · 0 元免单',
  carry: '带飞局 · 结算判决',
  atonement: '战犯赎罪局',
  offset: '功过相抵局',
  effort: '尽力局 · 免单',
  fuse: '连跪熔断 · 和平发育',
  manual: '手动裁定',
};

function toRef(player: PlayerScore, team: PlayerScore[]): MatchPlayerRef {
  return { playerId: player.playerId, displayName: distinguishPlayer(player, team) };
}

function isImmune(player: PlayerScore, features: AppConfig['features']): boolean {
  return features.highlightImmunity && player.hasImmunity;
}

/** 已有评分用于切换规则试算时，免死标记与名场面说明也要遵循本局开关。 */
export function withBillingImmunity(scored: ScoredMatch, enabled: boolean): ScoredMatch {
  if (enabled) return scored;
  return {
    ...scored,
    scores: scored.scores.map((p) => p.hasImmunity ? { ...p, hasImmunity: false } : p),
    highlights: scored.highlights.map((event) => ({
      ...event, description: event.description.replace(/，触发高光免死金牌(（结算面板）)?$/, '$1'),
    })),
  };
}

/** 安慰包免死只改变付款名单，表决资格仍属于当事人之外的四名队友。 */
export function consolationPlan(
  voters: MatchPlayerRef[], scores: PlayerScore[],
) {
  const immuneIds = new Set(scores.filter((p) => p.hasImmunity).map((p) => p.playerId));
  return {
    payers: voters.filter((p) => !immuneIds.has(p.playerId)),
    immune: voters.filter((p) => immuneIds.has(p.playerId)),
  };
}

function computeCarryPayments(
  scores: PlayerScore[],
  config: Pick<AppConfig, 'amounts' | 'features'>,
): RedPacketInstruction[] {
  const recipients = scores.filter((p) => p.normalizedScore > RECEIVER_ABOVE).map(p => toRef(p, scores));
  if (!recipients.length) return [];
  return scores.flatMap(payer => {
    const { payment } = scoreBand(payer.normalizedScore);
    if (!payment || !config.amounts[payment] || isImmune(payer, config.features)) return [];
    return [{
      payer: toRef(payer, scores), eligibleRecipients: recipients,
      amountYuan: config.amounts[payment], packetCount: recipients.length,
    }];
  });
}

function buildFinalCard(
  draft: BillingDraft,
  decision: ArbitrationDecision,
  timedOut: boolean,
): VerdictCard {
  const { matchId, won, kind, config, subject } = draft;
  const scored = withBillingImmunity(draft.scored, config.features.highlightImmunity);
  const players = scored.scores.map(p => toRef(p, scored.scores));
  let payments: RedPacketInstruction[] = [];
  let summary: string;
  const evidenceBlocked = scored.billingEligibility?.eligible === false;
  const evidenceNotice = evidenceBlocked
    ? scored.billingEligibility!.reasons.join('；') || '关键数据不足以确认账单'
    : undefined;

  if (evidenceBlocked) {
    summary = '证据不足，本局 0 元免单，评分仅供复盘。';
  } else if (kind === 'fuse') {
    summary = '连跪熔断生效，本局免单；复盘与名场面照常推送，赢下任意一局后自动恢复。';
  } else if (kind === 'peaceful') {
    const ranked = [...scored.scores].sort(compareMvp);
    const highest = ranked[0];
    const payers = ranked.filter((p) => scoreBand(p.normalizedScore).payment && !isImmune(p, config.features));
    summary = highest && highest.normalizedScore <= RECEIVER_ABOVE && payers.length
      ? `${payers.map((p) => `${p.champion ? championLabel(p.champion) : p.displayName} ${p.normalizedScore.toFixed(1)} 进${scoreBand(p.normalizedScore).label}线`).join('、')}，全队最高 ${highest.normalizedScore.toFixed(1)} 未越过 ${RECEIVER_ABOVE} 分收款线。缺收款侧，按「缺一侧即归零」全员 0 元免单。`
      : '胜局且缺收款或付款任一侧（或全员安全区/免死），按「缺一侧即归零」判定全员 0 元免单。';
  } else if (kind === 'effort') {
    summary = `败局没有低于 ${BREAKTHROUGH_BELOW} 分且需公审的队友，也没有终局孤身脱节争议，全员 0 元免单。`;
  } else if (kind === 'carry') {
    payments = computeCarryPayments(scored.scores, config);
    summary = payments.length === 0
      ? '本局涉及的付款档位为 0 元，全员免单。'
      : `付款组按 ${config.amounts.lightYuan} 元 / ${config.amounts.heavyYuan} 元两档发包，限收款组抢。`;
  } else if (kind === 'atonement' || kind === 'offset') {
    const approved = !timedOut && decision.kind === 'unanimousApproval';
    if (approved && subject) {
      const others = players.filter((p) => p.playerId !== subject.playerId);
      if (kind === 'atonement') {
        if (config.amounts.atonementYuan > 0 && others.length > 0) {
          payments = [
            {
              payer: subject,
              eligibleRecipients: others,
              amountYuan: config.amounts.atonementYuan,
              packetCount: others.length,
            },
          ];
        }
        summary =
          payments.length > 0
            ? `其余 ${others.length} 人 4/4 全票通过，战犯 ${subject.displayName} 发 ${config.amounts.atonementYuan} 元（${others.length} 个包）拼手气。`
            : '4/4 全票通过，但战犯赎罪包当前额度为 0 元，本局无红包指令。';
      } else {
        const amount = config.amounts.consolationPerPlayerYuan;
        const { payers, immune } = consolationPlan(others, scored.scores);
        if (amount === 0) {
          summary = '4/4 全票通过，但安慰包当前额度为 0 元，本局无红包指令。';
        } else if (!payers.length) {
          summary = '4/4 全票通过，四名队友均高光免死，本局 0 元免单。';
        } else {
          payments = payers.map((payer) => ({
            payer, eligibleRecipients: [subject], amountYuan: amount, packetCount: 1,
          }));
          const immunity = immune.length ? `${immune.length} 人高光免死，` : '';
          summary = `4/4 全票通过，${immunity}${payers.length} 人各发 ${amount} 元安慰包给 ${subject.displayName}（共 ${amount * payers.length} 元）。`;
        }
      }
    } else {
      summary = timedOut
        ? '5 分钟倒计时结束未获 4/4 全票，按铁律 0 元免单锁定。'
        : '表决未全票通过（维持默认），本局 0 元免单，每局最多 1 次表决。';
    }
  } else {
    summary = '本局进入手动裁定，默认 0 元免单。';
  }

  const totalPoolYuan = payments.reduce((sum, item) => sum + item.amountYuan, 0);

  return {
    matchId,
    kind,
    won,
    title: evidenceBlocked ? '证据不足 · 0 元免单' : VERDICT_TITLES[kind],
    algorithmVersion: scored.algorithmVersion,
    resultKnown: scored.resultKnown,
    scoreBoard: scored.scores,
    ...(scored.billingEligibility?.roleConflict && { roleConflict: true }),
    evidenceNotice,
    panelNote: [scored.roleNotice, ...(scored.structuralOmissions ?? []), scored.protectionNotice].filter(Boolean).join('。') || undefined,
    summary,
    highlights: scored.highlights,
    payments,
    totalPoolYuan,
  };
}

/**
 * 第一阶段：局势定性与仲裁分流。
 * - 胜局、尽力局和熔断局直接返回 lockedCard。
 * - 仅败局的战犯公审或功过相抵返回 request 与 5 分钟截止时间。
 */
export function evaluateMatch(input: EvaluateMatchInput): BillingDraft {
  const { matchId, won, scored, config, consecutiveLossesBefore } = input;
  const nowMs = input.nowMs ?? Date.now();
  const nextConsecutiveLosses = scored.resultKnown === false ? consecutiveLossesBefore : won ? 0 : consecutiveLossesBefore + 1;

  if (scored.billingEligibility?.eligible === false) {
    const draft: BillingDraft = {
      matchId, won, kind: 'manual', scored, config, request: null, deadlineMs: null,
      lockedCard: null, nextConsecutiveLosses, subject: null,
    };
    draft.lockedCard = buildFinalCard(draft, { kind: 'useDefault' }, false);
    return draft;
  }

  // 1. 3 连跪熔断优先于所有败局计费与表决
  if (!won && config.features.losingStreakFuse && nextConsecutiveLosses >= 3) {
    const draft: BillingDraft = {
      matchId,
      won,
      kind: 'fuse',
      scored,
      config,
      request: null,
      deadlineMs: null,
      lockedCard: null,
      nextConsecutiveLosses,
      subject: null,
    };
    draft.lockedCard = buildFinalCard(draft, { kind: 'useDefault' }, false);
    return draft;
  }

  // 2. 胜局：全员 Diff vs 带飞局
  if (won) {
    const hasRecipient = scored.scores.some((p) => p.normalizedScore > RECEIVER_ABOVE);
    const hasPayer = scored.scores.some((p) => scoreBand(p.normalizedScore).payment && !isImmune(p, config.features));
    const draft: BillingDraft = {
      matchId, won, kind: hasRecipient && hasPayer ? 'carry' : 'peaceful',
      scored, config, request: null, deadlineMs: null, lockedCard: null,
      nextConsecutiveLosses, subject: null,
    };
    draft.lockedCard = buildFinalCard(draft, { kind: 'useDefault' }, false);
    return draft;
  }

  // 3. 败局先取未免死的最低分突破口，再查终局孤身脱节，每局最多一次表决。
  const lowScorers = scored.scores
    .filter((p) => p.normalizedScore < BREAKTHROUGH_BELOW && !isImmune(p, config.features))
    .sort(compareCulprit);

  if (lowScorers.length > 0) {
    const culprit = toRef(lowScorers[0]!, scored.scores);
    return {
      matchId,
      won,
      kind: 'atonement',
      scored,
      config,
      request: { kind: 'unanimousVote', verdict: 'atonement', subject: culprit },
      deadlineMs: nowMs + ARBITRATION_TIMEOUT_MS,
      lockedCard: null,
      nextConsecutiveLosses,
      subject: culprit,
    };
  }

  const isolatedPlayers = scored.scores
    .filter((p) => p.isolatedDeathAtMs !== null && !isImmune(p, config.features))
    .sort((a, b) => (a.isolatedDeathAtMs ?? 0) - (b.isolatedDeathAtMs ?? 0) || compareCulprit(a, b));

  if (isolatedPlayers.length > 0) {
    const culpritScore = isolatedPlayers[0]!;
    const culprit = toRef(culpritScore, scored.scores);
    const kind: 'offset' | 'atonement' =
      culpritScore.normalizedScore > RECEIVER_ABOVE ? 'offset' : 'atonement';
    return {
      matchId,
      won,
      kind,
      scored,
      config,
      request: { kind: 'unanimousVote', verdict: kind, subject: culprit },
      deadlineMs: nowMs + ARBITRATION_TIMEOUT_MS,
      lockedCard: null,
      nextConsecutiveLosses,
      subject: culprit,
    };
  }

  // 4. 尽力局
  const draft: BillingDraft = {
    matchId,
    won,
    kind: 'effort',
    scored,
    config,
    request: null,
    deadlineMs: null,
    lockedCard: null,
    nextConsecutiveLosses,
    subject: null,
  };
  draft.lockedCard = buildFinalCard(draft, { kind: 'useDefault' }, false);
  return draft;
}

/**
 * 第二阶段：锁定仲裁结果，产出唯一最终 VerdictCard。
 * - 若 draft 已锁定（常规局/熔断局），直接原样返回，拒绝二次改账。
 * - 若超过 5 分钟截止（nowMs >= deadlineMs）或 timedOut=true，一律按 useDefault 锁定。
 */
export function resolveArbitration(
  draft: BillingDraft,
  decision: ArbitrationDecision,
  options: ResolveArbitrationOptions = {},
): VerdictCard {
  if (draft.lockedCard) return draft.lockedCard;
  const timedOut =
    Boolean(options.timedOut) ||
    (draft.deadlineMs !== null &&
      options.nowMs !== undefined &&
      options.nowMs >= draft.deadlineMs);
  const effectiveDecision: ArbitrationDecision = timedOut ? { kind: 'useDefault' } : decision;
  return buildFinalCard(draft, effectiveDecision, timedOut);
}
