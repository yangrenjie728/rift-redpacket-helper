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
        if (path.includes('timelines/') || path.endsWith('/timeline')) return null;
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
  console.log('Passed: draft join, quest confirmation, queue, in-game navigation, local trial, no unexpected calls.');
} finally {
  if (dirname(resolve(temp)) === resolve(tmpdir()) && basename(temp).startsWith('rift-ui-test-')) {
    await rm(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}
