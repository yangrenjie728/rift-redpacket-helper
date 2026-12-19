// Exercise the production UI with a synthetic desktop bridge and disposable
// browser profile. No Riot client, game, clipboard, KOOK or Codex is needed.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createSyntheticPanelSnapshot } from '../fixtures/panel-only-sample.ts';

const chrome = [process.env.CHROME_PATH, ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
  .filter(Boolean).flatMap(dir => [join(dir, 'Google/Chrome/Application/chrome.exe'),
    join(dir, 'Microsoft/Edge/Application/msedge.exe')])].find(p => p && existsSync(p));
if (!chrome) throw Error('Set CHROME_PATH to a Chromium browser executable.');

const participants = createSyntheticPanelSnapshot().players.map(p => ({
  puuid: p.playerId, participantId: p.participantId, championName: p.champion,
  teamId: p.teamId, teamPosition: p.role, ...p.stats, totalDamageDealtToChampions: p.stats.damageToChampions,
  totalDamageTaken: p.stats.damageTaken, damageDealtToTurrets: p.stats.turretDamage, timeCCingOthers: p.stats.crowdControlSeconds,
}));

async function exercise(players) {
  const callbacks = [], listeners = new Map(), unexpected = [];
  let phase, game = 701, reads = 0, party = 5, clipboardWrites = 0;
  function emit(value) {
    phase = value;
    callbacks[listeners.get('lcu-gameflow-phase')]({ payload: value });
  }
  window.onerror = message => unexpected.push(message);
  window.__TAURI_INTERNALS__ = {
    transformCallback: callback => callbacks.push(callback) - 1,
    async invoke(cmd, args) {
      if (cmd === 'lcu_discover') return { status: 'ready', credentials: { port: 1 } };
      if (cmd === 'clipboard_write_text') { ++clipboardWrites; return true; }
      if (cmd === 'plugin:event|listen') { listeners.set(args.event, args.handler); return args.handler; }
      if (cmd === 'lcu_watcher_start') { emit('ChampSelect'); return { connected: true }; }
      if (cmd === 'lcu_get_json') {
        ++reads;
        const path = args.path;
        if (['GameStart', 'InProgress', 'Reconnect'].includes(phase)) unexpected.push(path);
        if (path.endsWith('/lobby')) throw Error('draft roster only');
        if (path.endsWith('/lobby/members')) return players.slice(0, party);
        if (path.endsWith('current-summoner')) return { puuid: players[0].puuid };
        if (path.endsWith('eog-stats-block')) return { gameId: game };
        if (path.endsWith('/games/' + game)) return {
          gameId: game, gameCreation: Date.now(), gameDuration: 1800, mapId: 11, gameMode: 'CLASSIC',
          queueId: 440, participants: players, teams: [{ teamId: 100, win: true }, { teamId: 200, win: false }],
        };
        if (path.includes('timelines/') || path.endsWith('/timeline')) {
          if (game !== 701) return null;
          // This provider has minute frames but no role quest events.
          return { frames: [10, 14].map(minute => ({
            timestamp: minute * 60000,
            participantFrames: Object.fromEntries(players.map(p => {
              const carry = p.teamPosition === 'BOTTOM' && p.teamId === 100;
              return [p.participantId, { participantId: p.participantId,
                totalGold: 360 * minute + (carry ? 1300 : 0), xp: 365 * minute + (carry ? 800 : 0),
                minionsKilled: 6 * minute + (carry ? 20 : 0) }];
            })),
          })) };
        }
      }
      unexpected.push(cmd);
      throw Error('unexpected bridge call');
    },
  };
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(check, step) {
    for (let i = 0; i < 75; ++i) { if (check()) return; await pause(100); }
    throw Error('timeout ' + step);
  }
  const see = label => until(() => document.body.innerText.includes(label), label);
  async function click(label) {
    const button = () => [...document.querySelectorAll('button')].find(b =>
      !b.disabled && b.offsetWidth && b.textContent.includes(label));
    await until(button, label);
    button().click();
    await pause(100);
  }
  async function play() { emit('InProgress'); await pause(100); }
  function check(ok, message) { if (!ok) throw Error(message); }
  function onScreen(button) {
    const { x, y, width, height } = button.getBoundingClientRect();
    return width > 0 && height > 0 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }
  await click('规则与连接');
  await see('低于 80 分为突破口，80 至不足 85 分为微躺');
  const advanced = document.querySelector('details.advanced');
  advanced.querySelector('summary').click();
  const examples = [...advanced.querySelectorAll('button[data-scenario]')];
  check(examples.length === 7, 'missing example or exercise');
  const amount = document.querySelector('.amount-editor input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(amount, '7');
  amount.dispatchEvent(new Event('input', { bubbles: true }));
  for (const entry of examples) {
    entry.scrollIntoView({ block: 'center' });
    entry.click();
    await see('返回高级与演练');
    const back = document.querySelector('.scenario-nav button');
    check(onScreen(back) && !advanced.offsetWidth, 'example did not replace settings');
    if (entry.dataset.scenario === 'carry') {
      await see('参考奖池 ¥7');
      const light = document.querySelector('.score-light .score-readout')?.textContent;
      check(light?.includes('80.0') && light.includes('模拟 ¥2'), '80 must be the light tier');
    }
    if (entry.dataset.scenario === 'atonement') {
      const low = document.querySelector('.score-heavy .score-readout')?.textContent;
      check(low?.includes('79.0') && low.includes('突破口'), '79 must trigger a vote');
      check(!document.querySelector('.payment-list'), 'no payment before a vote');
      document.querySelector('.simulation input').click();
      await see('共 ¥5 · 4 个包');
      document.querySelector('.simulation input').click();
      await until(() => !document.querySelector('.payment-list'), 'declined vote must waive payment');
    }
    window.scrollTo(0, document.body.scrollHeight);
    await pause(100);
    check(onScreen(back), 'return button scrolled out of view');
    back.click();
    await until(() => document.activeElement === entry, 'return focus ' + entry.dataset.scenario);
    check(advanced.open && onScreen(entry) && amount.value === '7', 'lost origin or settings draft');
  }
  await click('看评分示例');
  await click('规则与连接');
  check(advanced.open && onScreen(examples[0]), 'settings tab lost the exercise list');
  await click('看评分示例');
  await click('核对时间');
  await click('补录双方时间');
  const escape = target => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  escape(document.querySelector('.quest-pair input'));
  await pause(100);
  check(!!document.querySelector('.scenario-nav'), 'Escape exited an active editor');
  escape(document.body);
  await until(() => document.activeElement === examples[0], 'keyboard return');
  await click('今晚有吗');
  await click('看个示例局');
  await click('返回首页');
  await see('开始今晚');
  check(document.activeElement?.textContent === '看个示例局', 'home example returned to wrong place');
  check(!reads && !clipboardWrites, 'an example triggered a client read or report');
  await click('开始今晚');
  await see('已核实 5 人');
  await play();
  const before = reads;
  await click('往局复盘');
  await see('赛后可刷新');
  await click('今晚有吗');
  await see('对局进行中');
  check(reads === before, 'in-game requests');
  emit('EndOfGame');
  await see('赛后复核');
  await click('规则与连接');
  document.querySelector('.advanced summary').click();
  await click('战犯公审');
  await click('返回高级与演练');
  check(document.querySelector('.advanced').open && !clipboardWrites, 'exercise affected a pending review');
  await click('返回复核');
  await until(() => document.querySelectorAll('.lane-leads button').length === 3, 'lane evidence buttons');
  const ad = document.querySelector('.lane-leads button[aria-label^="查看AD"]');
  check(ad?.textContent.includes('+'), 'leading carry has no visible lane points');
  ad.click();
  await see('任务项未计分');
  await see('补刀 +20');
  check(document.querySelector('.quest-roles button[aria-pressed=true]')?.textContent.includes('AD'), 'wrong lane selected');
  check(!document.querySelector('.quest-pair input'), 'read-only evidence opened an editor');
  document.querySelector('.quest-panel button[aria-expanded=true]').click();
  const carryPanel = document.querySelectorAll('.score-toggle')[3];
  carryPanel.click();
  const detail = document.getElementById(carryPanel.getAttribute('aria-controls'));
  await until(() => carryPanel.getAttribute('aria-expanded') === 'true', 'open AD detail');
  check(detail.innerText.includes('自动分最低 85 分'), 'missing baseline protection');
  check(detail.querySelector('.metric-table').textContent.includes('对线发育'), 'missing lane breakdown');
  detail.querySelector('.breakdown .method summary').click();
  await see('下路经验按双人线计算');
  carryPanel.click();
  await click('核对时间');
  await click('补录双方时间');
  const inputs = document.querySelectorAll('.quest-pair input');
  check(inputs.length === 2, 'missing pair');
  ['11:22', '14:56'].forEach((value, i) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inputs[i], value);
    inputs[i].dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('确认双方时间');
  await see('早 214 秒');
  await click('恢复原始记录');
  await see('按自动分结算');
  ++game; emit('ChampSelect'); await pause(200);
  await play(); emit('EndOfGame');
  await see('已收录后续 1 局');
  await click('按自动分结算');
  await see('第 2 局');
  await click('按自动分结算');
  await see('复制微信战报');
  ++game; party = 0;
  emit('Lobby'); await pause(150); emit('ChampSelect'); await pause(150);
  await play();
  const during = reads;
  await click('看上一局');
  await see('第 2 局 · 已锁单');
  await click('往局复盘');
  await click('第 1 局');
  await click('用原始战绩复盘试算');
  await see('离线试算');
  await click('今晚有吗');
  check(clipboardWrites === 2, 'expected exactly one report per confirmed match');
  check(reads === during, 'opening history caused a request');
  emit('EndOfGame');
  await see('未能核实五排');
  await see('选择本地录像');
  await click('往局复盘');
  check(document.querySelectorAll('.history-row').length === 3, 'missing or duplicated record');
  check(clipboardWrites === 2, 'a trial wrote a report');
  check(!JSON.stringify(localStorage).includes('synthetic-'), 'raw ID in storage');
  check(!unexpected.length, 'unexpected commands or errors ' + unexpected.join(', '));
}

const html = await readFile('data/峡谷红包助手-离线版.html', 'utf8');
const temp = await mkdtemp(join(tmpdir(), 'rift-ui-test-'));
try {
  const test = '<script>(' + exercise + ')(' + JSON.stringify(participants) + ')' +
    '.then(()=>document.body.innerText="SMOKE_OK",e=>document.body.innerText="SMOKE_FAIL "+e.message);</script>';
  const entry = join(temp, 'test.html');
  await writeFile(entry, html.replace('</body>', () => test + '</body>'));
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless=new', '--user-data-dir=' + join(temp, 'profile'), '--no-first-run', '--disable-background-networking',
    '--disable-sync', '--disable-extensions', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--virtual-time-budget=42000', '--dump-dom', pathToFileURL(entry).href,
  ], { timeout: 60_000, windowsHide: true, maxBuffer: 3_000_000 });
  if (!stdout.includes('<body>SMOKE_OK</body>')) {
    throw Error(stdout.match(/<body>(SMOKE_FAIL [^<]*)/)?.[1] ?? 'UI check did not finish');
  }
  console.log('Passed: example return, settings drafts, draft join, lane comparison, win floor, quest confirmation, queue, in-game navigation, local trial, no unexpected calls.');
} finally {
  if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('rift-ui-test-')) {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}
