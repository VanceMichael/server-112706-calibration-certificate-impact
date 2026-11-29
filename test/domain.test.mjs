import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  spanIntersect, spanSubtract, spanSubtractMany, mergeSpans, partitionSpan,
  dateIn, effectiveWithdrawals,
} from '../src/domain.mjs';

test('半开区间相交与相减', () => {
  assert.deepEqual(spanIntersect([5, 96], [55, 82]), [55, 82]);
  assert.equal(spanIntersect([55, 75], [75, 82]), null, '端点相接不相交');
  assert.deepEqual(spanSubtract([5, 96], [55, 82]), [[5, 55], [82, 96]]);
  assert.deepEqual(spanSubtractMany([0, 100], [[10, 20], [30, 40]]), [[0, 10], [20, 30], [40, 100]]);
});

test('相邻区间合并仅用于展示', () => {
  assert.deepEqual(mergeSpans([[5, 25], [25, 37], [60, 70]]), [[5, 37], [60, 70]]);
});

test('按切割点切分基本小段', () => {
  assert.deepEqual(partitionSpan([5, 96], [[40, 65]]), [[5, 40], [40, 65], [65, 96]]);
  assert.deepEqual(partitionSpan([57, 72], [[55, 65], [65, 75]]), [[57, 65], [65, 72]]);
});

test('有效期含起点不含终点', () => {
  assert.equal(dateIn('2026-12-01', '2026-12-01', '2027-03-01'), true);
  assert.equal(dateIn('2027-03-01', '2026-12-01', '2027-03-01'), false);
});

test('恢复通知只解除其指向通知覆盖区间中的相交部分', () => {
  const notices = [
    { id: 'N1', cert: 'R1', kind: 'withdraw', at: '2027-01-18', affectedFrom: '2026-12-09', affectedUntil: '2026-12-20', span: [55, 82], issuer: 'north' },
    { id: 'N2', cert: 'R1', kind: 'withdraw', at: '2027-01-19', affectedFrom: '2026-12-12', affectedUntil: '2026-12-14', span: [25, 37], issuer: 'north' },
    { id: 'N3', cert: 'R1', kind: 'restore', at: '2027-01-25', supersedes: 'N1', span: [75, 82], issuer: 'north' },
  ];
  const effective = effectiveWithdrawals(notices, 'R1');
  assert.deepEqual(effective.map(w => w.span), [[55, 75], [25, 37]]);
  const n1 = effective.find(w => w.notice === 'N1');
  assert.equal(n1.from, '2026-12-09', '恢复沿用被指向通知的发生期');
  assert.equal(n1.until, '2026-12-20');
});
