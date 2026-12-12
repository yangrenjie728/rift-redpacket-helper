/** 离线演示账单（纯构造，不读配置、不发请求、不含真实玩家信息）。 */
import { ROLES, type NightLedger, type VerdictCard } from '../shared';

const p = (playerId: string, displayName: string) => ({ playerId, displayName });

export function mockVerdictCard(): VerdictCard {
  return {
    matchId: 'preview-match-01',
    kind: 'carry',
    won: true,
    algorithmVersion: 'v2',
    scoreBoard: [
      { ...p('p-top', '演示上单'), role: ROLES[0], champion: 'Ornn', normalizedScore: 78, reasons: ['有效承伤扣分'] },
      { ...p('p-jungle', '演示打野'), role: ROLES[1], champion: 'Vi', normalizedScore: 128, reasons: ['目标伤害加分'] },
      { ...p('p-mid', '演示中单'), role: ROLES[2], champion: 'Ahri', normalizedScore: 121, reasons: ['输出效率加分'] },
      { ...p('p-ad', '演示 AD'), role: ROLES[3], champion: 'Jinx', normalizedScore: 111, reasons: ['推塔贡献加分'] },
      { ...p('p-support', '演示辅助'), role: ROLES[4], champion: 'Leona', normalizedScore: 62, reasons: ['参团贡献扣分'] },
    ].map((player) => ({ ...player, hasImmunity: player.role === 'JUNGLE', isolatedDeathAtMs: null })),
    title: '双核带飞局 · 最终判决书',
    summary: '收款组限抢，付款组按 2 元 / 5 元两档发包。',
    highlights: [
      { timestampMs: 1_560_000, description: '26:00 模拟打野经济落后时抢下大龙，触发高光免死金牌' },
      { timestampMs: 1_920_000, description: '32:00 模拟双核 >115 分，辅助成突破口' },
    ],
    payments: [
      { payer: p('p-top', '演示上单'), eligibleRecipients: [p('p-jungle', '演示打野'), p('p-mid', '演示中单')], amountYuan: 2, packetCount: 2 },
      { payer: p('p-support', '演示辅助'), eligibleRecipients: [p('p-jungle', '演示打野'), p('p-mid', '演示中单')], amountYuan: 5, packetCount: 2 },
    ],
    totalPoolYuan: 7,
  };
}

export function mockNightLedger(): NightLedger {
  return {
    sessionId: 'preview-session-01',
    wins: 2,
    losses: 1,
    totalPaidYuan: 7,
    players: [
      { ...p('p-top', '演示上单'), paidYuan: 2, receivedFen: null },
      { ...p('p-jungle', '演示打野'), paidYuan: 0, receivedFen: null },
      { ...p('p-mid', '演示中单'), paidYuan: 0, receivedFen: null },
      { ...p('p-ad', '演示AD'), paidYuan: 0, receivedFen: null },
      { ...p('p-support', '演示辅助'), paidYuan: 5, receivedFen: null },
    ],
    biggestWinners: [],
    topPayers: [p('p-support', '演示辅助')],
  };
}

export type LockedInput = VerdictCard | NightLedger;

export function kindOfLockedInput(input: LockedInput): 'verdict' | 'night-ledger' {
  return 'matchId' in input ? 'verdict' : 'night-ledger';
}
