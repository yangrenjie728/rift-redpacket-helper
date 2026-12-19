import { deathRiskNote, explainScore, metricReading, signed, type ScoreItem } from '../../scoring/explain';
import { laneSummary } from '../../scoring/laning';
import { championLabel, playerDisplayName, type PlayerScore } from '../../shared';
import { ROLE_LABELS } from '../mock/adapter';
import { CopyText } from './CopyText';
import { LaneFacts } from './LaneReview';

type Explanation = NonNullable<ReturnType<typeof explainScore>>;

export function tone(n: number) {
  return n > 0 ? 'gain' : n < 0 ? 'deduction' : 'even';
}

function evidence(item: ScoreItem) {
  if (item.key === 'excessDeaths') return '额外扣分';
  if (item.key === 'roleQuest') return '同位置时间差';
  if (item.key === 'laneLead') return '同一时刻对位差';
  const bases = new Set(item.dimensions.map(d => d.evidence));
  if (bases.has('structural')) return '本场未提供';
  if (bases.has('missing')) return item.counted ? '仅按已知下限' : '己方缺项';
  if (bases.has('opponentMissing')) return '对位缺项';
  if (item.paired) return bases.has('differentBasis') ? '仅基础项对位' : '双方结算数据';
  return bases.has('differentBasis') ? '口径不同，只看个人' : '只看个人';
}

const notes: Record<string, string> = {
  participation: '参团率与每分钟击杀助攻数合看，队伍击杀少时降低影响。',
  kda: '有效 KDA 按位置折算助攻，除以阵亡数加 1.2。参战少时限制加分。',
  survival: '每 10 分钟阵亡越少越好。参战少时限制加分。',
  damageEfficiency: '对英雄伤害除以获得的金币。',
  tower: '按每分钟推塔伤害计分，极高值有上限。',
  damageShare: '个人对英雄伤害占全队的比例。',
  durability: '按每分钟承伤和阵亡数折算，频繁阵亡会降低收益。',
  vision: '按每分钟视野得分与分路基准比较。',
  earlyParticipation: '看前 15 分钟参与的击杀数占同期队伍击杀的比例。',
  cc: '按每分钟控制时长计分，极高值有上限。',
  allyProtection: '把提供给队友的治疗和护盾合起来看。',
};

function formula(e: Explanation, player: PlayerScore) {
  return [
    ['起点', '100'], ['加分', signed(e.positive)], ['扣分', signed(e.negative)],
    ...(e.calibration ? [['校准', signed(e.calibration)]] : []),
    ['队内换算', signed(e.team)],
    ...(player.review ? [['AI 复核', signed(player.review.delta * 10)]] : []),
    ['最终', player.normalizedScore.toFixed(1)],
  ] as const;
}

function teamExplanation(e: Explanation, player: PlayerScore) {
  const net = e.positive + e.negative + e.calibration;
  const gap = net + e.team;
  const vsMean = gap === 0 ? '与队内均分持平' :
    '比队内均分' + (gap > 0 ? '高 ' : '低 ') + (Math.abs(gap) / 10).toFixed(1) + ' 分';
  return '个人分项合计 ' + signed(net) + '，换算后' + vsMean + '。' +
    (player.projection?.winFloor ? '胜局个人表现达标，自动分最低 85 分。' : '');
}

function breakdownText(player: PlayerScore, e: Explanation, context: string) {
  const missing = e.items.filter(i => !i.counted);
  return [
    '【' + context + '】' + ROLE_LABELS[player.role] + ' ' + playerDisplayName(player.displayName) +
      (player.champion ? ' · ' + championLabel(player.champion) : ''),
    formula(e, player).map(([name, n]) => name + ' ' + n).join('  '),
    teamExplanation(e, player),
    ...(player.deathRisk ? [deathRiskNote(player)] : []),
    ...laneSummary(player),
    ...e.items.filter(i => i.counted && i.tenths !== 0).map(i =>
      i.label + ' ' + signed(i.tenths) + '　' + metricReading(i) +
      (i.dimensions[0]?.referenceValue != null ? ' / 基准 ' + metricReading(i, 'reference') : '') +
      (i.paired && i.key !== 'laneLead' ? ' / 对位 ' + metricReading(i, 'rival') : '（' + evidence(i) + '）')),
    ...(missing.length ? ['未计入 ' + missing.map(i => i.label).join('、')] : []),
    '同项已合并分路和英雄专长。复核前队内均分为 100。',
  ].join('\n');
}

export function ScoreDetails({ player, explanation: e, context }: {
  player: PlayerScore; explanation: Explanation; context: string;
}) {
  const missing = e.items.filter(i => !i.counted);
  const max = Math.max(1, ...e.items.map(i => Math.abs(i.tenths)));
  const primary = e.main.map(i => notes[i.key]).filter(Boolean);
  return <div className="breakdown">
    <div className="equation" aria-label="得分计算">
      {formula(e, player).map(([name, n]) => <div key={name}><small>{name}</small>
        <b className={n?.startsWith('+') || n?.startsWith('-') ? tone(Number(n)) : ''}>{n}</b></div>)}
    </div>
    {player.deathRisk && <p className="banner amber">{deathRiskNote(player)}</p>}
    <p className="fine-print">{teamExplanation(e, player)}</p>
    <LaneFacts score={player} />
    <div className="metric-table">
      <div className="metric-line metric-header"><span>项目 / 权重</span><span>本局数据</span><span>个人 / 对位修正</span><span>计分</span></div>
      {e.items.filter(i => i.counted).map(item => <div className="metric-line" key={item.key}>
        <div><strong>{item.label}</strong><small>{item.key === 'excessDeaths' ? '递进扣分'
          : item.key === 'roleQuest' ? '对位修正'
          : Number((item.weight * 100).toFixed(1)) + '%' + (item.dimensions.some(d => d.key.endsWith('-specialty')) ? ' · 专长' : '')}</small></div>
        <div className="metric-data"><span>{metricReading(item)}</span>
          <small>{[item.dimensions[0]?.referenceValue != null ? '基准 ' + metricReading(item, 'reference') : '',
            item.paired && item.key !== 'laneLead' ? '对位 ' + metricReading(item, 'rival') : ''].filter(Boolean).join(' · ')}</small>
          {!item.paired && <small className="mobile-evidence">{evidence(item)}</small>}</div>
        <div className="metric-source" data-paired={item.paired} title={evidence(item)}>
          <span>{signed(item.tenths - item.laneTenths)}{item.paired && ' / ' + signed(item.laneTenths)}</span>
          <small>{evidence(item)}</small>
        </div>
        <div className={'metric-delta ' + tone(item.tenths)}><b>{signed(item.tenths)}</b>
          <i aria-hidden="true" style={{ transform: 'scaleX(' + Math.abs(item.tenths) / max + ')' }} /></div>
      </div>)}
    </div>
    {missing.length > 0 && <p className="fine-print">缺少数据，未计加扣分　{missing.map(i => i.label).join('、')}</p>}
    <details className="method"><summary>分路基准和队内换算怎么算？</summary>
      <p>常规对位项目中，个人表现占 72%，对位差距占 28%。同项已合并分路和英雄专长。即使领先对手，低于分路基准仍可能扣分。存活项看阵亡频率，越低越好。</p>
      {e.items.some(i => i.key === 'laneLead' && i.counted) &&
        <p>对线发育比较双方 10 分钟和 14 分钟的经济、经验和补刀差，前者占 35%，后者占 65%。缺项不计。对线经济、对线经验只和个人基准比较，不再重复计算对手差距。</p>}
      {player.role === 'BOTTOM' && <p>下路伤害转化按英雄伤害除以金币计算。参考值从 20 分钟的 1.35 逐渐升到 30 分钟的 1.80，两端保持不变。功能射手的参考值再降低 5%，部分输出权重分给控制。下路经验按双人线计算。</p>}
      {player.roleQuest && <p>分线任务单独比较同位置完成时间。前 30 秒不计分，之后按差距逐渐加减，差 3 分 30 秒到顶，单项最多约 4 分。</p>}
      {player.deathRisk && <p>频繁阵亡会额外扣分，并逐步限制从队内比较中获得的加分。单次阵亡的原因需要人工核对，房主可在 AI 判分中补充有效牺牲。</p>}
      {primary.length > 0 && <p>{primary.join('')}</p>}
      <p>队内换算让五人自动分均值为 100，方便比较同一局的贡献。每个人从 100 分起步，与另外四人逐一比较。胜局个人综合表现达到分路基准，自动分最低 85 分。队内换算已包含在计算式里。房主采纳的 AI 复核分最后单独加减，每人最多 ±15 分，不影响队友得分。</p>
    </details>
    <div className="actions"><CopyText label="复制个人明细" text={breakdownText(player, e, context)} /></div>
  </div>;
}
