import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { reconcileReceipts, summarizeNightLedger } from '../../billing/ledger';
import { NightBill, parseReceiptDraft, receiptDraftState } from '../components/NightBill';

const players = [{ playerId: 'a', displayName: '队友甲' }, { playerId: 'b', displayName: '队友乙' }];
function bill(receiptsFenByPlayerId: Record<string, number | null>, totalPoolYuan = 5) {
  return summarizeNightLedger({
    players, sessionId: 'night', receiptsFenByPlayerId, identityByPlayerId: { alt: 'a' },
    cards: [{
      matchId: 'match', kind: 'carry', title: '', summary: '', highlights: [], won: true,
      totalPoolYuan,
      payments: totalPoolYuan ? [{ payer: players[0]!, eligibleRecipients: [players[1]!], amountYuan: totalPoolYuan, packetCount: 1 }] : [],
    }],
  });
}
function render(ledger: ReturnType<typeof bill>, locked = false, connected = false) {
  return renderToStaticMarkup(createElement(NightBill, {
    ledger, locked, connected, count: 1, reportText: '模拟战报', onReceipt() {}, onBack() {}, onReset() {}, async onShare() { return ''; },
  }));
}

test('缺项可以分享，已填金额恰好等于应发也不把留空的人计为零', () => {
  for (const received of [null, 0, 499, 500]) {
    const ledger = bill({ a: received, b: null });
    const check = reconcileReceipts(ledger);
    assert.equal(check.differenceFen, 500 - (received ?? 0));
    assert.equal(check.missing, received === null ? 2 : 1);
    assert.equal(check.blocked, false);
    assert.deepEqual(ledger.biggestWinners, []);
    const html = render(ledger);
    assert.match(html, /到账未填齐/);
    assert.match(html, /<textarea[^>]+>模拟战报/);
    assert.match(html, /<button class="btn primary">复制收队战报发微信/);
  }
});

test('超额一分或填齐后少一分都不能评赢家、复制或推送', () => {
  for (const b of [0, null, 2]) {
    const ledger = bill({ a: b === null ? 501 : 499, b });
    assert.equal(reconcileReceipts(ledger).blocked, true);
    assert.deepEqual(ledger.biggestWinners, []);
    for (const connected of [false, true]) {
      const html = render(ledger, false, connected);
      assert.match(html, b === 0 ? /还差 ¥0.01/ : /超出应发 ¥0.01/);
      assert.match(html, /<button class="btn primary" disabled/);
      assert.doesNotMatch(html, /模拟战报/);
    }
  }
});

test('按实收最高评选，支持并列和多号合并，零奖池无赢家', () => {
  assert.deepEqual(bill({ a: 200, alt: 51, b: 249 }).biggestWinners, [players[0]]);
  assert.deepEqual(bill({ a: 250, b: 250 }).biggestWinners, players);
  assert.deepEqual(bill({ a: 0, b: 0 }, 0).biggestWinners, []);
  assert.equal(reconcileReceipts(bill({ a: 0, b: 0 }, 0)).blocked, false);
});

test('仲裁期间即使金额一致也不开放分享或新开一晚', () => {
  const html = render(bill({ a: 500, b: 0 }), true);
  assert.match(html, /仲裁进行中/);
  assert.match(html, /<button class="btn primary" disabled/);
  assert.match(html, /<button class="btn quiet" disabled/);
  assert.doesNotMatch(html, /模拟战报/);
});

test('非法到账不会四舍五入或补成零，合并及累计溢出不展示虚假赢家', () => {
  for (const alt of [NaN, Infinity, -1, 0.1, Number.MAX_SAFE_INTEGER]) {
    const ledger = bill({ a: 1, alt, b: 499 });
    assert.equal(ledger.players[0]?.receivedFen, null);
    assert.deepEqual(ledger.biggestWinners, []);
  }
  assert.equal(reconcileReceipts(bill({ a: Number.MAX_SAFE_INTEGER, b: 1 })).invalid, true);
  assert.equal(parseReceiptDraft('90071992547409.92'), undefined);
  for (const a of [0, 1, 10, 100, 1000, Number.MAX_SAFE_INTEGER]) {
    const { rows } = receiptDraftState(bill({ a }).players, {});
    assert.equal(parseReceiptDraft(rows[0]!.text), a);
  }
});
