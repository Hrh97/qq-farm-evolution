'use strict';
// 回归测试：牧场设施自动升级（2026-11-30）。
//
// 需求：用户想在牧场里自动升级设施（窝/棚/牧草机），但要有预算护栏：
//   - 优先完成已到时的升级（completeUpgrade，零成本）；
//   - 新升级只在开关开启、每日额度充足、余额足够、单笔上限允许时才发起；
//   - 窝/棚（扩容栏舍）优先于牧草机（只是加大草仓），避免把金券浪费在收益低的牧草机；
//   - 手动确认中的升级不得被自动流程抢占。
//
// 本测试锁住 upgradeDemand / slotEnabled / allowance 的这些约定。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repo = fs.realpathSync(path.join(__dirname, '../..'));
const policy = require('../src/services/ranch-policy');

const DEFAULT = policy.DEFAULT_POLICY;
const facility = (overrides = {}) => ({
  id: '10001', moduleType: 6, level: 1,
  upgrade: { status: 'available', canStart: true, canComplete: false, costs: [{ id: '1007', count: '6000' }] },
  ...overrides,
});
const state = (facilities, coupons = '100000') => ({
  facilities,
  currencies: [{ id: '1007', count: coupons, available: coupons, total: coupons, locked: '0' }],
});
const on = (overrides = {}) => ({ ...DEFAULT, enabled: true, facilityUpgrade: true, upgradeDailyLimit: 100000, ...overrides });

test('开关关闭时不产出升级动作', () => {
  const r = policy.upgradeDemand(DEFAULT, state([facility()]), {});
  assert.equal(r.reason, 'upgrade_disabled');
  assert.equal(r.selected, undefined);
});

test('优先完成已到时的升级（零成本）', () => {
  const ready = facility({ id: '10002', upgrade: { status: 'ready', canStart: false, canComplete: true, costs: [] } });
  const r = policy.upgradeDemand(on(), state([facility(), ready]), {});
  assert.equal(r.selected.action, 'completeUpgrade');
  assert.equal(r.selected.input.facilityId, '10002');
});

test('无升级目标 / 条件未满足时给出原因', () => {
  assert.equal(policy.upgradeDemand(on(), state([facility({ upgrade: { status: 'not_available', canStart: false, canComplete: false } })]), {}).reason, 'no_upgrade_target');
  assert.equal(policy.upgradeDemand(on(), state([facility({ upgrade: { status: 'not_available', canStart: false, canComplete: false, nextLevel: 2 } })]), {}).reason, 'upgrade_locked');
});

test('窝/棚优先于牧草机', () => {
  const coop = facility({ id: '10001', moduleType: 6 });
  const machine = facility({ id: '10002', moduleType: 8 });
  const r = policy.upgradeDemand(on(), state([machine, coop]), {});
  assert.equal(r.selected.input.facilityId, '10001');
});

test('免费升级优先（零成本不占额度）', () => {
  const paid = facility({ id: '10001', moduleType: 6 });
  const free = facility({ id: '10002', moduleType: 8, upgrade: { status: 'available', canStart: true, canComplete: false, costs: [] } });
  // 额度只剩 5000，付费升级做不了，但免费的照做
  const r = policy.upgradeDemand(on({ upgradeDailyLimit: 5000 }), state([paid, free]), {});
  assert.equal(r.selected.input.facilityId, '10002');
});

test('同类设施挑花费低的先升（回本快）', () => {
  const cheap = facility({ id: '10001', moduleType: 6 });
  const dear = facility({ id: '10002', moduleType: 6, upgrade: { status: 'available', canStart: true, canComplete: false, costs: [{ id: '1007', count: '155000' }] } });
  const r = policy.upgradeDemand(on(), state([dear, cheap]), {});
  assert.equal(r.selected.input.facilityId, '10001');
});

test('每日额度不足时不发起升级', () => {
  const r = policy.upgradeDemand(on({ upgradeDailyLimit: 5000 }), state([facility()]), {});
  assert.equal(r.reason, 'upgrade_daily_limit');
});

test('单笔花费上限拦截昂贵升级', () => {
  const r = policy.upgradeDemand(on({ upgradeMaxCost: 5000 }), state([facility()]), {});
  assert.equal(r.reason, 'upgrade_cost_too_high');
});

test('保留金券后余额不足时不发起', () => {
  const r = policy.upgradeDemand(on({ upgradeReserve: 99999 }), state([facility()]), {});
  assert.equal(r.reason, 'insufficient_balance');
});

test('余额充足且各项预算允许时发起升级', () => {
  const r = policy.upgradeDemand(on(), state([facility()]), {});
  assert.equal(r.selected.action, 'upgrade');
  assert.equal(r.selected.input.facilityId, '10001');
});

test('slotEnabled 要求开关开启且每日额度大于 0', () => {
  const slot = policy.SLOTS.find(s => s.upgrade);
  assert.ok(slot);
  assert.equal(policy.slotEnabled(DEFAULT, slot), false);
  assert.equal(policy.slotEnabled(on(), slot), true);
  assert.equal(policy.slotEnabled(on({ upgradeDailyLimit: 0 }), slot), false);
});

test('isAutomaticActionEnabled 兼容 upgrade 与 completeUpgrade', () => {
  const slot = policy.SLOTS.find(s => s.upgrade);
  const index = policy.SLOTS.indexOf(slot);
  assert.equal(policy.isAutomaticActionEnabled(on(), 'upgrade', index), true);
  assert.equal(policy.isAutomaticActionEnabled(on(), 'completeUpgrade', index), true);
  assert.equal(policy.isAutomaticActionEnabled(DEFAULT, 'upgrade', index), false);
});

test('normalizePolicy 校验升级参数', () => {
  assert.throws(() => policy.normalizePolicy(on({ facilityUpgrade: true, upgradeDailyLimit: 0 }), { previous: DEFAULT }), /升级花费上限/);
  // 从存储读回时保留暂停状态，不报错
  assert.doesNotThrow(() => policy.normalizePolicy(on({ facilityUpgrade: true, upgradeDailyLimit: 0 }), { fromStorage: true }));
});
