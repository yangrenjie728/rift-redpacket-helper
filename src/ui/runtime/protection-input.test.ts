import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scoringExample } from '../mock/example';
import { buildPlayContext } from './play-context';
import { canEnter, confirmDraft, draftFor, enterSuggestions, readSuggestions } from './protection-input';
import { AppConfigSchema } from '../../shared';
import { processMatchSnapshot } from './session';

test('截图中的英文名、数字英雄和中文名可核对，未知或重名不按行号猜玩家', () => {
  const { players } = scoringExample();
  players[4]!.champion = 'Champion#117';
  const lulu = { hero: 'Lulu', healing: 1972, shielding: 8534 };
  const rows = readSuggestions({ rows: [lulu, { ...lulu, hero: 'Example handle' }] }, players);
  assert.deepEqual(rows.map(r => [r.hero, r.index]), [['璐璐', 4], ['', -1]]);
  assert.equal(readSuggestions({ rows: [{ ...lulu, hero: '璐璐' }] }, players)[0]!.index, 4);
  players[9]!.champion = 'Lulu';
  assert.equal(readSuggestions({ rows: [lulu] }, players)[0]!.index, -1);
  for (const invalid of [{ rows: Array(11).fill(lulu) }, { rows: [{ ...lulu, healing: -1 }] },
    { rows: [{ ...lulu, shielding: 3.5 }] }, { rows: [{ ...lulu, account: 'fake' }] }]) {
    assert.throws(() => readSuggestions(invalid, players));
  }
});

test('两张图片可依次补不同列，草稿不改快照，已有列不覆盖，空白与零区分', () => {
  const { players } = scoringExample();
  const p = players[4]!;
  const row = { hero: '璐璐', index: 4, healing: 0, shielding: null };
  const empty = draftFor(players, new Map());
  const first = enterSuggestions(empty, [row], players);
  assert.equal(empty[4]!.healing, '');
  assert.deepEqual(confirmDraft(players, first).get(p.playerId), { healing: 0 });
  const second = enterSuggestions(first, [{ ...row, healing: 5000, shielding: 7123 }], players);
  assert.deepEqual(confirmDraft(players, second).get(p.playerId), { healing: 0, shielding: 7123 });
  assert.equal(p.stats.allyHealing, null);
  assert.throws(() => enterSuggestions(empty, [row, row], players));
  for (const invalid of ['1.2', '-10', '12k', '10000001', 'NaN']) {
    second[4]!.shielding = invalid;
    assert.throws(() => confirmDraft(players, second));
  }
  p.stats.allyHealing = 2500;
  assert.equal(canEnter(p, 'healing'), false);
  assert.equal(confirmDraft(players, first).size, 0);
});

test('软辅确认补录后自动分与判分上下文同步，复盘仍不入账，已锁卡不会被撤销动作改写', () => {
  const snapshot = scoringExample();
  const p = snapshot.players[4]!;
  const vote = new Map([[p.playerId, { healing: 1972, shielding: 8534 }]]);
  const config = AppConfigSchema.parse({});
  const params = { snapshot, config, consecutiveLossesBefore: 0, mode: 'replay' as const };
  const result = processMatchSnapshot({ ...params, protection: vote });
  assert.ok(result.ok);
  const score = result.scored.scores.find(s => s.playerId === p.playerId)!;
  const context = buildPlayContext(snapshot, score, '龙团保护后排');
  assert.match(context.events[0]!, /房主核对.*1972.*8534.*10506.*勿重复计分/);
  assert.equal(result.draft.previewOnly, true);
  assert.equal(processMatchSnapshot({ ...params, mode: 'live', protection: vote }).ok, false);
  vote.clear();
  assert.equal(score.protection?.total, 10506);
  assert.equal(snapshot.players[4]!.stats.allyHealing, null);
  assert.match(result.draft.lockedCard!.panelNote!, /补录/);
});
