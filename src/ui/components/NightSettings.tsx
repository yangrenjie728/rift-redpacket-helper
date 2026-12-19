import { useRef, useState } from 'react';
import { AppConfigSchema, NightAmountsSchema, type AppConfig, type MatchPlayerRef, type NightAmounts } from '../../shared';
import { BAND_SUMMARY } from '../../billing/bands';
import { SCENARIOS } from '../mock/adapter';

const amountLabels = {
  lightYuan: '微躺', heavyYuan: '突破口', atonementYuan: '赎罪', consolationPerPlayerYuan: '安慰',
} satisfies Record<keyof NightAmounts, string>;
const amountKeys = Object.keys(amountLabels) as (keyof NightAmounts)[];
const presets = [
  ['轻松局', [1, 2, 2, 1]], ['标准局', [2, 5, 5, 1]], ['刺激局', [5, 10, 10, 2]],
] as const;

export function AmountBar({ amounts, editing, disabled, onToggle, onApply }: {
  amounts: NightAmounts; editing: boolean; disabled: boolean; onToggle: () => void; onApply: (value: NightAmounts) => void;
}) {
  const toggle = useRef<HTMLButtonElement>(null);
  return <div className="amount-bar">
    <button ref={toggle} className="btn amount-button" aria-expanded={editing} disabled={disabled} onClick={onToggle}>
      {amountKeys.map((key) => <span key={key}>{amountLabels[key]} <b>¥{amounts[key]}{key === 'consolationPerPlayerYuan' ? '/人' : ''}</b></span>)}
      <span className="edit-symbol" aria-hidden="true">✎</span>
    </button>
    {editing && <AmountEditor amounts={amounts} disabled={disabled}
      onCancel={() => { onToggle(); toggle.current?.focus(); }}
      onApply={(value) => {
        onApply(value);
        toggle.current?.focus();
      }} />}
  </div>;
}

function AmountEditor({ amounts, disabled, onApply, onCancel, showPresets = false }: {
  amounts: NightAmounts; disabled: boolean; onApply: (value: NightAmounts) => void; onCancel?: () => void; showPresets?: boolean;
}) {
  const [draft, setDraft] = useState(() => amountKeys.map((key) => String(amounts[key])));
  const [notice, setNotice] = useState('');
  function save(raw: readonly (string | number)[]) {
    const values = raw.map(String);
    const result = NightAmountsSchema.safeParse(Object.fromEntries(amountKeys.map((key, i) => [key,
      /^\d+$/.test(values[i] ?? '') ? Number(values[i]) : -1])));
    if (!result.success) {
      setNotice('请输入非负整数，突破口金额须大于或等于微躺金额。');
      return;
    }
    setDraft(values);
    setNotice('已保存金额档位');
    onApply(result.data);
  }

  return <form className="amount-editor" onSubmit={(event) => { event.preventDefault(); save(draft); }}>
    {showPresets && <div className="actions presets">
      {presets.map(([label, values]) => <button className="btn secondary small" type="button" disabled={disabled}
        key={label} onClick={() => save(values)}>{label} <span>{values.join('/')}</span></button>)}
    </div>}
    <div className="amount-inputs">
      {amountKeys.map((key, i) => <label key={key}>{amountLabels[key]}{i === 3 ? '（元/人）' : '（元）'}
        <input type="number" min="0" step="1" required inputMode="numeric" value={draft[i]} disabled={disabled}
          onChange={(event) => setDraft((previous) => previous.map((value, index) => i === index ? event.target.value : value))} />
      </label>)}
    </div>
    <div className="actions"><button className="btn secondary small" disabled={disabled}>保存金额</button>
      {onCancel && <button className="btn quiet small" type="button" onClick={onCancel}>取消</button>}
      <span className="fine-print" role="status">{notice}</span></div>
  </form>;
}

export interface KookPreferences {
  enabled: boolean;
  channelId: string;
  bindings: Record<string, string>;
}

export const DEFAULT_KOOK: KookPreferences = { enabled: false, channelId: '', bindings: {} };
const PREF_KEY = 'rift-night-preferences-v2';
export type ThemePreference = 'system' | 'light' | 'dark';

export function loadPreferences() {
  let stored: Record<string, unknown> = {};
  try { stored = JSON.parse(localStorage.getItem(PREF_KEY) ?? '{}') ?? {}; } catch { /* Storage may be disabled. */ }
  const parsed = AppConfigSchema.safeParse(stored.config);
  const rawKook = stored.kook as Partial<KookPreferences> | undefined;
  const channelId = typeof rawKook?.channelId === 'string' && /^\d+$/.test(rawKook.channelId) ? rawKook.channelId : '';
  const bindings = Object.fromEntries(Object.entries(rawKook?.bindings ?? {}).filter(([id, value]) => id && typeof value === 'string' && /^\d+$/.test(value)));
  return {
    reviewFirst: stored.reviewFirst !== false,
    theme: (stored.theme === 'light' || stored.theme === 'dark' ? stored.theme : 'system') as ThemePreference,
    config: parsed.success ? { ...parsed.data, kook: undefined } : AppConfigSchema.parse({}),
    kook: { enabled: rawKook?.enabled === true, channelId, bindings },
  };
}

export function savePreferences(theme: ThemePreference, config: AppConfig, kook: KookPreferences, reviewFirst = true) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify({
      theme, reviewFirst, config: { amounts: config.amounts, features: config.features, copyToClipboard: config.copyToClipboard,
        scoringVersion: config.scoringVersion },
      kook: { enabled: kook.enabled, channelId: kook.channelId, bindings: kook.bindings },
    }));
  } catch { /* Preferences remain available for this session. */ }
}

function Switch({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void;
}) {
  return <label className="toggle-row"><span>{label}</span>
    <input type="checkbox" role="switch" checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.target.checked)} />
  </label>;
}

export function NightSettings({ config, locked, players, openingReady, kook, token, onApply, onKook, onOpening, onScenario, openingStatus, review }: {
  review?: { enabled: boolean; pending: boolean; set: (value: boolean) => void };
  config: AppConfig; locked: boolean; players: MatchPlayerRef[]; openingReady: boolean; kook: KookPreferences; token: string;
  onApply: (config: AppConfig) => void; onKook: (prefs: KookPreferences, token: string) => void;
  onOpening: () => void; onScenario: (id: string) => void; openingStatus: string;
}) {
  const [localChannel, setLocalChannel] = useState<string | null>(null);
  const [localToken, setLocalToken] = useState<string | null>(null);
  const [manualId, setManualId] = useState('');
  const [settingsNotice, setSettingsNotice] = useState('');
  const [bindingDraft, setBindingDraft] = useState<Record<string, string>>({});
  const members = [...players, ...Object.keys({ ...kook.bindings, ...bindingDraft })
    .filter((id) => !players.some((p) => p.playerId === id)).map((id) => ({ playerId: id, displayName: id }))];
  function saveKook() {
    const channelId = (localChannel ?? kook.channelId).trim();
    const nextToken = (localToken ?? token).trim();
    const bindings = Object.fromEntries(Object.entries({ ...kook.bindings, ...bindingDraft })
      .map(([id, value]) => [id, value.trim()] as const).filter(([, value]) => value));
    if (!/^\d+$/.test(channelId) || Object.values(bindings).some((value) => !/^\d+$/.test(value))) {
      setSettingsNotice('频道 ID 和队友账号 ID 请填写数字。');
      return;
    }
    onKook({ ...kook, channelId, bindings }, nextToken);
    setBindingDraft({});
    setLocalToken(null);
    setLocalChannel(null);
    setSettingsNotice(nextToken ? '已保存，Token 仅本次打开有效。' : '已保存频道与队友绑定，填入 Token 后即可使用机器人。');
  }

  return <div className="page-stack">
    <h1>规则与连接</h1>
    {locked && <div className="banner amber" role="status">{review?.pending ? '复核' : '仲裁'}进行中，配置已锁定</div>}
    <section className="card"><h2>今晚金额档位</h2>
      <p className="fine-print">{BAND_SUMMARY}</p>
      <p className="fine-print">败局优先公审未免死的最低分突破口，其次看终局孤身脱节。其余 4 人须在 5 分钟内全票同意才发包。</p>
      <AmountEditor amounts={config.amounts} disabled={locked} showPresets onApply={(amounts) => onApply({ ...config, amounts })} />
    </section>
    <section className="card"><h2>玩法开关</h2>
      {([['highlightImmunity', '高光免死'], ['losingStreakFuse', '3 连跪熔断']] as const)
        .map(([key, label]) => <Switch label={label} key={key} disabled={locked} checked={config.features[key]}
          onChange={(value) => onApply({ ...config, features: { ...config.features, [key]: value } })} />)}
      {review && <Switch label="赛后先复核，再结算（可选 AI 判分）" disabled={locked} checked={review.enabled} onChange={review.set} />}
      <Switch label="锁单后自动复制微信战报" disabled={locked} checked={config.copyToClipboard}
        onChange={(copyToClipboard) => onApply({ ...config, copyToClipboard })} />
      <details className="method">
        <summary>对线发育、队内换算和频繁阵亡怎么算？</summary>
        <p>上单、中单和 AD 按 10、14 分钟的经济、经验与补刀差计算对线发育。任务时间缺失时，发育差仍计分。下路伤害转化参考值随时长和英雄职责调整。</p>
        <p>自动分队内均分 100。胜局个人综合表现达到分路基准时，自动分最低 85 分。AI 调整另算。</p>
        <p>每 10 分钟阵亡超过 3 次后递进扣分，达到 4 次时自动分最高 115。坦克前排、开团硬辅、节奏工具野的两条线分别为 3.5 和 4.5 次。短于 20 分钟的对局按 20 分钟折算这两条线。</p>
        <p>输出辅助的伤害占比与伤害转化合计占 9.8%，更看重视野、控制与参团。</p>
        <p>分线任务单独比较同位置的完成时间。相差 30 秒内不计分，差 3 分 30 秒达到上限，单项最多约 4 分。物品变化要经房主核实，时间缺失不补零。前期经济差、经验差和阵亡地点可在个人明细核对。</p>
        <p>如果阵亡换来了关键收益，在赛后复核中补充时间、行动和结果。房主确认的 AI 调整在自动分后生效，每人最多 ±15 分。</p>
      </details>
    </section>
    <section className="card"><h2>KOOK 群机器人 <small>可选</small></h2>
      <Switch label="启用群机器人" disabled={locked} checked={kook.enabled}
        onChange={(enabled) => onKook({ ...kook, enabled }, token)} />
      {kook.enabled ? <div className="connection-form">
        <label>文字频道 ID<input inputMode="numeric" disabled={locked} value={localChannel ?? kook.channelId}
          onChange={(e) => setLocalChannel(e.target.value)} /></label>
        <label>机器人 Token<input type="password" autoComplete="off" disabled={locked} value={localToken ?? token}
          onChange={(e) => setLocalToken(e.target.value)} /></label>
        {members.length > 0 && <fieldset className="bindings"><legend>队友账号绑定</legend>
          {members.map((p) => <label key={p.playerId}><span>{p.displayName}</span>
            <input inputMode="numeric" placeholder="KOOK 账号 ID" disabled={locked}
              value={bindingDraft[p.playerId] ?? kook.bindings[p.playerId] ?? ''}
              onChange={(e) => setBindingDraft((previous) => ({ ...previous, [p.playerId]: e.target.value }))} />
          </label>)}
        </fieldset>}
        <details><summary>手动添加游戏账号</summary>
          <div className="actions">
            <input aria-label="游戏账号标识" placeholder="游戏账号标识" disabled={locked} value={manualId}
              onChange={(event) => setManualId(event.target.value)} />
            <button className="btn secondary small" disabled={locked || !manualId.trim()} onClick={() => {
              const id = manualId.trim();
              setBindingDraft((previous) => ({ ...previous, [id]: previous[id] ?? kook.bindings[id] ?? '' }));
              setManualId('');
            }}>添加</button>
          </div>
        </details>
        <div className="actions">
          <button className="btn secondary" disabled={locked} onClick={saveKook}>保存连接设置</button>
          <button className="btn primary" disabled={locked || !config.kook || !openingReady || localToken !== null || localChannel !== null || Object.keys(bindingDraft).length > 0}
            onClick={onOpening}>发送开盘认领卡</button>
        </div>
        {!openingReady && <p className="fine-print">进入 5 人组队大厅后即可发送开盘认领卡。</p>}
        <p role="status" className="fine-print">{settingsNotice} {openingStatus}</p>
      </div> : <p className="muted">不配置也能正常用，一键复制发微信/QQ 群。</p>}
    </section>
    <details className="card advanced"><summary>高级与演练</summary>
      <div className="actions">
        <button className="btn secondary small" data-scenario="panel-example" onClick={() => onScenario('panel-example')}>看评分示例</button>
        {SCENARIOS.map(scenario => <button className="btn secondary small" data-scenario={scenario.id} aria-label={'演练 ' + scenario.label}
          key={scenario.id} onClick={() => onScenario(scenario.id)}>{scenario.label}</button>)}
      </div>
      <Switch label="离线复盘对照旧版评分（V1）" checked={config.scoringVersion === 'v1'} disabled={locked}
        onChange={(checked) => onApply({ ...config, scoringVersion: checked ? 'v1' : 'v2' })} />
      <p className="fine-print">国服客户端连接只读。对局期间暂停读取战绩，赛后在桌面显示结果。</p>
    </details>
  </div>;
}
