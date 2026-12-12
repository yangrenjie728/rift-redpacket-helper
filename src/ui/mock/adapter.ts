/**
 * T06A 模拟适配区（demo adapter）。
 * 只负责把演示剧本转换成 src/shared 的既有类型：正式 T06 接入 T02~T05 后，
 * 可用真实 ScoredMatch / VerdictCard / NightLedger 替换本文件与 SCENARIOS 数据源，
 * UI 组件不依赖本文件的实现细节。
 */
import sample from '../../shared/mock-match.json';
import {
  ROLES,
  type AppConfig,
  type ArbitrationDecision,
  type ArbitrationRequest,
  type MatchHighlight,
  type MatchPlayerRef,
  type MatchSnapshot,
  type NightLedger,
  type NightLedgerPlayer,
  type PlayerScore,
  type RedPacketInstruction,
  type Role,
  type ScoredMatch,
  type VerdictCard,
  type VerdictKind,
} from '../../shared';

const match = sample as MatchSnapshot;

export const ROLE_LABELS: Record<Role, string> = {
  TOP: '上单',
  JUNGLE: '打野',
  MIDDLE: '中单',
  BOTTOM: 'AD',
  UTILITY: '辅助',
};

/** 本晚固定五人（取自 T01 Mock 样本的我方队伍），保持共享契约中的稳定 id。 */
export const OUR_PLAYERS: MatchPlayerRef[] = match.players
  .filter((player) => player.teamId === match.ourTeamId)
  .map((player) => ({ playerId: player.playerId, displayName: player.displayName }));

const ref = (index: number): MatchPlayerRef => OUR_PLAYERS[index] ?? OUR_PLAYERS[0]!;
const refs = (indices: number[]): MatchPlayerRef[] => indices.map(ref);

export interface DemoScenario {
  id: 'peaceful' | 'effort' | 'carry' | 'offset' | 'atonement' | 'fuse';
  label: string;
  caption: string;
  flow: string;
  kind: VerdictKind;
  won: boolean;
  /** 依 ROLES 顺序的 5 个队内 100 分归一化得分。 */
  scores: number[];
  /** 高光免死金牌持有者下标。 */
  immune: number[];
  /** 25 分钟后孤身脱节阵亡者下标。 */
  isolatedIndex: number | null;
  /** 公审 / 安慰包当事人下标。 */
  subjectIndex: number | null;
  highlights: MatchHighlight[];
  arbitration: 'none' | 'vote';
}

const highlight = (timestampMs: number, description: string): MatchHighlight => ({ timestampMs, description });

/** 演示剧本：与 PRD 4.3 五类局势 + 4.4 熔断对应，不读取任何真实对局数据。 */
export const SCENARIOS: DemoScenario[] = [
  {
    id: 'peaceful',
    label: '模拟免单赛况',
    caption: '太平局 · 赢，全员安全区',
    flow: '常规局 · 跳过仲裁',
    kind: 'peaceful',
    won: true,
    scores: [104, 108, 96, 102, 90],
    immune: [],
    isolatedIndex: null,
    subjectIndex: null,
    highlights: [
      highlight(1_920_000, '32:00 我方五人抱团推平中路高地，无孤身脱节阵亡'),
      highlight(2_010_000, '33:30 游戏结束，全员处于 85~115 安全区'),
    ],
    arbitration: 'none',
  },
  {
    id: 'effort',
    label: '尽力局免单',
    caption: '败，无突破口也无终局争议',
    flow: '常规局 · 跳过仲裁',
    kind: 'effort',
    won: false,
    scores: [102, 107, 100, 94, 97],
    immune: [],
    isolatedIndex: null,
    subjectIndex: null,
    highlights: [highlight(1_980_000, '33:00 高地正面团灭后落败，五人同时阵亡，不判定孤身脱节')],
    arbitration: 'none',
  },
  {
    id: 'carry',
    label: '双核带飞',
    caption: '赢 · 收款组 >115 与付款组 <85 同时成立',
    flow: '带飞局 · 按分数直接结算',
    kind: 'carry',
    won: true,
    scores: [78, 128, 121, 111, 62],
    immune: [1],
    isolatedIndex: null,
    subjectIndex: null,
    highlights: [
      highlight(1_560_000, '26:00 模拟打野经济落后时抢下大龙，触发高光免死金牌'),
      highlight(1_920_000, '32:00 打野 / 中双双 >115 分，上单微躺、辅助成突破口'),
    ],
    arbitration: 'none',
  },
  {
    id: 'offset',
    label: '功过相抵',
    caption: '败 · >115 C 位终局孤身脱节，无 <70 突破口',
    flow: '争议局 · 4/4 全票',
    kind: 'offset',
    won: false,
    scores: [96, 102, 122, 92, 88],
    immune: [],
    isolatedIndex: 2,
    subjectIndex: 2,
    highlights: [
      highlight(1_880_000, '31:20 模拟中单在敌方野区孤身脱节阵亡（周围 0 队友）'),
      highlight(1_908_000, '31:48 大龙失守，随后基地爆炸'),
    ],
    arbitration: 'vote',
  },
  {
    id: 'atonement',
    label: '战犯公审',
    caption: '败 · 全场 <70 分突破口，优先于终局争议',
    flow: '争议局 · 4/4 全票',
    kind: 'atonement',
    won: false,
    scores: [108, 112, 102, 66, 112],
    immune: [],
    isolatedIndex: null,
    subjectIndex: 3,
    highlights: [
      highlight(1_685_000, '28:05 模拟 AD 下路连续孤身深入，归一化 66 分成全场突破口'),
      highlight(1_980_000, '33:00 按优先级铁律仅处理突破口，不连环批斗'),
    ],
    arbitration: 'vote',
  },
  {
    id: 'fuse',
    label: '3 连跪熔断',
    caption: '当晚连输 3 局 · 和平发育模式',
    flow: '常规局 · 跳过仲裁',
    kind: 'fuse',
    won: false,
    scores: [108, 102, 98, 94, 98],
    immune: [],
    isolatedIndex: null,
    subjectIndex: null,
    highlights: [highlight(2_040_000, '34:00 当晚第 3 次落败，复盘与名场面照常推送，红包指令栏免单')],
    arbitration: 'none',
  },
];

export const findScenario = (id: string): DemoScenario =>
  SCENARIOS.find((scenario) => scenario.id === id) ?? SCENARIOS[0]!;

export interface DemoFeatures {
  highlightImmunity: boolean;
  losingStreakFuse: boolean;
}

/** 开关只影响演示呈现：熔断关闭时按尽力局处理；免死金牌关闭时不显示金牌。 */
export function effectiveScenario(scenario: DemoScenario, features: DemoFeatures): DemoScenario {
  if (scenario.id === 'fuse' && !features.losingStreakFuse) {
    return { ...findScenario('effort'), label: '3 连跪熔断（开关已关）', caption: '熔断开关关闭，按尽力局免单处理' };
  }
  return scenario;
}

export function scoreBand(score: number): { label: string; tone: 'up' | 'safe' | 'light' | 'heavy' } {
  if (score > 115) return { label: '大腿', tone: 'up' };
  if (score >= 85) return { label: '安全区', tone: 'safe' };
  if (score >= 70) return { label: '微躺', tone: 'light' };
  return { label: '突破口', tone: 'heavy' };
}

export function buildScoredMatch(scenario: DemoScenario, features: DemoFeatures): ScoredMatch {
  const scores: PlayerScore[] = ROLES.map((role, index) => ({
    ...ref(index),
    role,
    champion: match.players[index]?.champion,
    reasons: ['演练评分'],
    normalizedScore: scenario.scores[index] ?? 100,
    hasImmunity: features.highlightImmunity && scenario.immune.includes(index),
    isolatedDeathAtMs: scenario.isolatedIndex === index ? 1_880_000 : null,
  }));
  return { scores, highlights: scenario.highlights };
}

export function buildArbitrationRequest(scenario: DemoScenario): ArbitrationRequest | null {
  if (scenario.arbitration === 'vote') {
    const subject = scenario.subjectIndex ?? 0;
    return {
      kind: 'unanimousVote',
      verdict: scenario.id === 'offset' ? 'offset' : 'atonement',
      subject: ref(subject),
    };
  }
  return null;
}

/** 带飞局默认账单：按档位发包，红包个数 = 收款人数；缺任一侧即归零。 */
function carryPayments(scenario: DemoScenario, amounts: AppConfig['amounts']): RedPacketInstruction[] {
  const recipientIndices = scenario.scores
    .map((score, index) => ({ score, index }))
    .filter(({ score }) => score > 115)
    .map(({ index }) => index);
  const payerIndices = scenario.scores
    .map((score, index) => ({ score, index }))
    .filter(({ score }) => score < 85)
    .map(({ index }) => index);
  if (recipientIndices.length === 0 || payerIndices.length === 0) return [];
  return payerIndices.map((index) => ({
    payer: ref(index),
    eligibleRecipients: refs(recipientIndices),
    amountYuan: (scenario.scores[index] ?? 100) < 70 ? amounts.heavyYuan : amounts.lightYuan,
    packetCount: recipientIndices.length,
  }));
}

/** 四票通过后的账单：战犯赎罪 4 个包 / 功过相抵其余 4 人各 1 个安慰包。 */
function approvedPayments(scenario: DemoScenario, amounts: AppConfig['amounts']): RedPacketInstruction[] {
  const subject = scenario.subjectIndex ?? 0;
  const others = OUR_PLAYERS.map((_, index) => index).filter((index) => index !== subject);
  if (scenario.kind === 'atonement') {
    return [{
      payer: ref(subject),
      eligibleRecipients: refs(others),
      amountYuan: amounts.atonementYuan,
      packetCount: 4,
    }];
  }
  // 解读 PRD 3.1「其余 4 人合发，每人 1 元（共 4 元）」：4 人各发 1 元给当事人。
  return others.map((index) => ({
    payer: ref(index),
    eligibleRecipients: [ref(subject)],
    amountYuan: amounts.consolationPerPlayerYuan,
    packetCount: 1,
  }));
}

const VERDICT_TITLE: Record<VerdictKind, string> = {
  peaceful: '太平局 · 0 元免单',
  effort: '尽力局 · 免单',
  carry: '双核带飞局',
  offset: '功过相抵局',
  atonement: '战犯赎罪局',
  fuse: '连跪熔断 · 和平发育',
  manual: '手动裁定',
};

export interface CardBuildOptions {
  decision: ArbitrationDecision;
  amounts: AppConfig['amounts'];
  features: DemoFeatures;
  matchId: string;
  timeout: boolean;
}

/** 唯一的出卡口：一局只调用一次，卡内 payments 与 totalPoolYuan 同源计算。 */
export function buildVerdictCard(scenario0: DemoScenario, options: CardBuildOptions): VerdictCard {
  const scenario = effectiveScenario(scenario0, options.features);
  const { decision, amounts, matchId, timeout } = options;
  let payable: RedPacketInstruction[] = [];

  if (scenario.kind === 'carry') {
    payable = carryPayments(scenario, amounts);
  } else if (
    (scenario.kind === 'atonement' || scenario.kind === 'offset') &&
    decision.kind === 'unanimousApproval'
  ) {
    payable = approvedPayments(scenario, amounts);
  }

  // 当前额度为 0 元时不产出红包指令，最终卡与纯文本都不会把 0 元发包 @ 给任何人。
  const payments = payable.filter((payment) => payment.amountYuan > 0);
  const totalPoolYuan = payments.reduce((sum, payment) => sum + payment.amountYuan, 0);
  const voteKind = scenario.kind === 'atonement' || scenario.kind === 'offset';
  let summary: string;
  if (scenario.kind === 'fuse') {
    summary = '连跪熔断生效，本局免单；复盘与名场面照常记录。';
  } else if (scenario.kind === 'carry') {
    summary = totalPoolYuan
      ? `收款组限抢，付款组按 ${amounts.lightYuan} 元 / ${amounts.heavyYuan} 元两档发包。`
      : '本局涉及的付款档位为 0 元，全员免单。';
  } else if (voteKind) {
    const approved = decision.kind === 'unanimousApproval';
    summary = approved
      ? scenario.kind === 'atonement'
        ? amounts.atonementYuan > 0
          ? `其余 4 人 4/4 全票通过，战犯发 ${amounts.atonementYuan} 元（4 个包）拼手气。`
          : '4/4 全票通过，但战犯赎罪包当前额度为 0 元，本局无红包指令。'
        : amounts.consolationPerPlayerYuan > 0
          ? `4/4 全票通过，其余 4 人各 ${amounts.consolationPerPlayerYuan} 元安慰包。`
          : '4/4 全票通过，但安慰包当前额度为 0 元，本局无红包指令。'
      : timeout
        ? '5 分钟倒计时结束未获 4/4 全票，按 0 元免单锁定。'
        : '维持默认：0 元，不发不罚，每局最多 1 次表决。';
  } else {
    summary = '缺收款或付款任一侧，按「缺一侧即归零」判定全员 0 元免单，直接下一把。';
  }

  return {
    matchId,
    kind: scenario.kind,
    won: scenario.won,
    title: VERDICT_TITLE[scenario.kind],
    summary,
    highlights: scenario.highlights,
    payments,
    totalPoolYuan,
  };
}

export interface DemoRound {
  index: number;
  scenario: DemoScenario;
  /** 开局时冻结的本局额度与开关，仲裁期间切设置或改定额不影响本局。 */
  lockedConfig: AppConfig;
  request: ArbitrationRequest | null;
  card: VerdictCard | null;
  secondsLeft: number;
  deadline: number | null;
  note: string;
}

export interface LockedRound {
  index: number;
  card: VerdictCard;
}

export function buildNightLedger(rounds: LockedRound[], receipts: Record<string, number | null>): NightLedger {
  const players: NightLedgerPlayer[] = OUR_PLAYERS.map((player) => ({
    ...player,
    paidYuan: rounds.reduce(
      (sum, round) => sum + round.card.payments
        .filter((payment) => payment.payer.playerId === player.playerId)
        .reduce((inner, payment) => inner + payment.amountYuan, 0),
      0,
    ),
    receivedFen: receipts[player.playerId] ?? null,
  }));
  const reported = players.filter((player) => player.receivedFen !== null);
  const maxReceived = Math.max(0, ...reported.map((player) => player.receivedFen ?? 0));
  const maxPaid = Math.max(0, ...players.map((player) => player.paidYuan));
  return {
    sessionId: 'demo-session-01',
    wins: rounds.filter((round) => round.card.won).length,
    losses: rounds.filter((round) => !round.card.won).length,
    totalPaidYuan: rounds.reduce((sum, round) => sum + round.card.totalPoolYuan, 0),
    players,
    // 未上报实际到账时不产生最大赢家（与共享类型注释一致）。
    biggestWinners: maxReceived > 0
      ? reported.filter((player) => player.receivedFen === maxReceived).map(({ playerId, displayName }) => ({ playerId, displayName }))
      : [],
    topPayers: maxPaid > 0
      ? players.filter((player) => player.paidYuan === maxPaid).map(({ playerId, displayName }) => ({ playerId, displayName }))
      : [],
  };
}

export const formatYuan = (yuan: number): string => yuan.toFixed(2);

export function cardToPlainText(card: VerdictCard): string {
  const lines = [
    `【峡谷红包局 · 最终判决书】${card.title}`,
    `${card.won ? '胜局' : '败局'} · 本局唯一最终卡`,
    card.summary,
    '名场面：',
    ...card.highlights.map((item) => `  · ${item.description}`),
    '红包指令（付款人 → 金额 → 收款人）：',
    ...(card.payments.length > 0
      ? card.payments.map((payment) =>
          `  @${payment.payer.displayName} → ${formatYuan(payment.amountYuan)} 元 / ${payment.packetCount} 包 → ${payment.eligibleRecipients.map((p) => `@${p.displayName}`).join(' ')}`)
      : ['  · 本局免单，无红包指令']),
    `奖池合计 ¥${formatYuan(card.totalPoolYuan)}`,
    '（演示文本 · KOOK 推送仅模拟，未发送任何请求）',
  ];
  return lines.join('\n');
}
