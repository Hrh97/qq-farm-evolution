'use strict';
// 回归测试：好友牧场「本轮请求预算不足，已为农场与场景恢复保留额度」。
//
// 根因（2026-11-30 实测定位）：
//   1) game-scene-coordinator 的 profileAllows 用固定预留 8 判断准入：
//        windowCount + maxCalls + 8 <= totalLimit
//      60s 总预算 80、自身稳定占用 60+ 时这个式子必然越界 → 牧场被永久挡在门外，
//      而治理器此时其实还放行（windowCount < totalLimit）。门槛比治理器严格，
//      导致「预算不足」却没有任何请求被真正限流。
//   2) 图鉴奖励每轮巡查都无条件执行 checkAndClaimIllustratedRewards()，
//      每次 1 次 ClaimAllRewardsV2 + 2 次背包读取；而且点券物品 ID 写错
//      （找 500，实际是 1002），导致 ticketGain 恒为 0，图鉴奖励从未真正领取成功，
//      纯属白烧 3 次请求/轮。
//   3) 同一轮农场 tick 里，化肥礼包扫描、种子礼包扫描、种植选种各读一次背包，
//      ItemService.Bag 实测 16~23 次/分钟，是 60s 预算的最大占用者。
//
// 本测试锁住三件事：
//   A) 准入门槛：窗口紧张时只要还塞得下就放行，宽裕时仍保留满额余量；
//   B) 图鉴领奖：不再每轮无条件发请求，且点券 ID 修正为 1002；
//   C) 背包读取：自动化路径在短 TTL 内复用同一份快照，背包变更后立即失效。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(os.tmpdir());
const repo = fs.realpathSync(path.join(__dirname, '../..'));
assert.ok(temp !== repo && !temp.startsWith(repo + path.sep));
const prefix = path.resolve(temp, 'farm-ranch-budget-');
assert.equal(path.dirname(prefix), temp);
const root = fs.mkdtempSync(prefix);
function fixturePath(name) {
  const target = path.resolve(root, name);
  assert.equal(path.dirname(target), root);
  return target;
}
process.env.FARM_DATA_DIR = root;
process.env.FARM_PRIVATE_CONFIG_FILE = fixturePath('private-config.json');
process.env.FARM_LOG_DIR = fixturePath('logs');
process.env.FARM_SESSION_LOG_DIR = fixturePath('session-logs');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { createGameSceneCoordinator, sceneAdmission, SCENE_METHOD, SCENE_SERVICE } = require('../src/runtime/game-scene-coordinator');

function coordinatorWithProfile(profile) {
  const calls = [];
  const identity = { key: 'fixture-login', connected: true, level: 30, revision: 1 };
  const scene = createGameSceneCoordinator({
    now: () => 1800000000000, totalMs: 1000, identity: () => identity, priority: () => false,
    profile: () => profile,
    encodeScene: id => Buffer.from([id]),
    decodeScene: body => body,
    send: async (service, method) => { calls.push(method); return { body: Buffer.from([1]) }; },
  });
  return { scene, calls };
}

function profile(overrides = {}) {
  return {
    policySupported: true, enabled: true,
    totalLimit: 80, effectiveTotalLimit: 80, perMethodLimit: 30,
    windowCount: 0, rosterSize: 2, droppedTotal: 0,
    top: [{ method: `${SCENE_SERVICE}.${SCENE_METHOD}`, count: 1 }],
    ...overrides,
  };
}

test('A1 窗口宽裕时仍保留满额余量，避免挤占农场与场景恢复', () => {
  // windowCount=17 → remaining=63，reserve=min(8, max(2, 63/4=15))=8
  // 需要 7+8=15 ≤ 63，放行。
  const r = sceneAdmission(profile({ windowCount: 17 }), 7, 3);
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.reserve, 8);
});

test('A2 窗口紧张但仍塞得下时放行（旧口径 windowCount+maxCalls+8 会误杀）', () => {
  // windowCount=68 → remaining=12，reserve=min(8,max(2,12/4=3))=3
  // 需要 7+3=10 ≤ 12 → 放行。旧口径 68+7+8=83 > 80 → 拒绝。
  const r = sceneAdmission(profile({ windowCount: 68 }), 7, 3);
  assert.equal(r.allowed, true, r.reason);
  assert.equal(r.remaining, 12);
  assert.equal(r.reserve, 3);
  // 旧口径在此窗口必然越界
  assert.ok(68 + 7 + 8 > 80);
});

test('A3 窗口确实塞不下时仍然拒绝', () => {
  // windowCount=76 → remaining=4，reserve=min(8,max(2,1))=2 → 7+2=9 > 4 → 拒绝。
  const r = sceneAdmission(profile({ windowCount: 76 }), 7, 3);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'no_room');
});

test('A4 watch 模式按治理器同口径用放宽后的总预算判断', () => {
  // 治理器 watch 模式总预算 ×1.5；准入也必须用同一口径，
  // 否则 watch 期间反而比治理器更严（治理器放行、准入拒绝）。
  const r = sceneAdmission(profile({ windowCount: 100, effectiveTotalLimit: 120 }), 7, 3);
  assert.equal(r.allowed, true, r.reason);
  // 按裸 totalLimit=80 算就不通过
  assert.equal(sceneAdmission(profile({ windowCount: 100 }), 7, 3).allowed, false);
});

test('A5 单方法上限仍然生效（不放宽场景登录的 method 限值）', () => {
  const r = sceneAdmission(profile({
    windowCount: 0, perMethodLimit: 2,
    top: [{ method: `${SCENE_SERVICE}.${SCENE_METHOD}`, count: 2 }],
  }), 7, 3);
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'method_limit');
});

test('A6 真实链路：窗口紧张时牧场场景能真正进入（旧口径会在准入就拒）', async () => {
  const identity = { key: 'fixture-login', connected: true, level: 30, revision: 1 };
  const calls = [];
  // 不依赖 protobufjs：把场景 id 编进响应体，decode 时还原。
  const encodeScene = id => Buffer.from(String(id));
  const decodeScene = body => ({
    global_scene_id: Number(body.toString()),
    farm_scene_ext_data: Buffer.from([1]),
    big_farm_scene_ext_data: Buffer.from([8, 1]),
  });
  const scene = createGameSceneCoordinator({
    now: () => 1800000000000, totalMs: 1000, identity: () => identity, priority: () => false,
    profile: () => profile({ windowCount: 68 }),
    encodeScene, decodeScene,
    send: async (service, method, body) => {
      calls.push(method);
      if (method === SCENE_METHOD) {
        const id = Number(body.toString());
        return { body: encodeScene(id) };
      }
      return { body: Buffer.from([1]) };
    },
  });
  const value = await scene.run(async () => ({ ok: true }), { maxCalls: 7 });
  assert.equal(value.ok, true);
  // 进牧场 + 恢复农场各一次场景登录
  assert.deepEqual(calls, [SCENE_METHOD, SCENE_METHOD]);
});

test('B1 图鉴领奖不再每轮无条件执行，只在红点触发或兜底到期时发请求', () => {
  const taskSrc = fs.readFileSync(path.join(repo, 'core/src/services/task.js'), 'utf8');
  // checkAndClaimTasks / onTaskClaimTimer 里的调用必须走 'poll'（内部有间隔判断）
  assert.ok(!/await checkAndClaimIllustratedRewards\(\);/.test(taskSrc),
    '仍存在无参的 checkAndClaimIllustratedRewards() 调用（每轮都会发请求）');
  assert.ok(taskSrc.includes("checkAndClaimIllustratedRewards('poll')"),
    '缺少兜底轮询调用');
  // 红点推送必须已接线
  assert.ok(taskSrc.includes("networkEvents.on('illustratedRewardRedDot', onIllustratedRedDot)"),
    '未接线图鉴红点推送');
  // 红点推送在网络层必须被识别（此前落在「未识别推送」）
  const netSrc = fs.readFileSync(path.join(repo, 'core/src/utils/network.js'), 'utf8');
  assert.ok(netSrc.includes('IllustratedRewardRedDotNotifyV2'),
    '网络层未识别图鉴红点推送');
  assert.ok(netSrc.includes("networkEvents.emit('illustratedRewardRedDot'"),
    '网络层未派发图鉴红点事件');
});

test('B2 点券物品 ID 必须是 1002（500 在物品目录里不存在）', () => {
  const taskSrc = fs.readFileSync(path.join(repo, 'core/src/services/task.js'), 'utf8');
  const items = require('../src/gameConfig/ItemInfo.json');
  const arr = Array.isArray(items) ? items : (items.items || Object.values(items));
  const coupon = arr.find(row => Number(row.id) === 1002);
  assert.ok(coupon, '物品目录里应存在 ID=1002');
  assert.equal(String(coupon.name), '点券');
  assert.ok(!arr.some(row => Number(row.id) === 500), 'ID=500 不应存在于物品目录');
  // getTicketBalanceFromBag 必须找 1002
  const fn = taskSrc.slice(taskSrc.indexOf('async function getTicketBalanceFromBag'));
  assert.ok(fn.slice(0, 600).includes('=== 1002'), 'getTicketBalanceFromBag 仍找错误的点券 ID');
});

test('C1 自动化背包读取走短 TTL 缓存，且与面板缓存分开', () => {
  const whSrc = fs.readFileSync(path.join(repo, 'core/src/services/warehouse.js'), 'utf8');
  assert.ok(whSrc.includes('async function getBagForAutomation()'), '缺少自动化背包缓存读取');
  assert.ok(whSrc.includes('const AUTOMATION_BAG_CACHE_MS = 5 * 1000'), '自动化缓存窗口缺失');
  // 化肥扫描 / 种子礼包两条「扫描型」路径走缓存
  const fertilizer = whSrc.slice(whSrc.indexOf('async function autoOpenFertilizerGiftPacks'));
  assert.ok(fertilizer.slice(0, 400).includes('getBagForAutomation()'), '化肥扫描未走缓存');
  const seedGift = whSrc.slice(whSrc.indexOf('async function autoOpenSeedGiftPacks'));
  assert.ok(seedGift.slice(0, 300).includes('getBagForAutomation()'), '种子礼包未走缓存');
  // 选种必须保持无缓存：种下的是此刻真实拥有的种子数量，快照会过期
  const bagSeeds = whSrc.slice(whSrc.indexOf('async function getBagSeeds()'));
  assert.ok(!bagSeeds.slice(0, 200).includes('getBagForAutomation()'),
    '选种路径不应走缓存（会读到过期种子数量）');
  // 失效必须连带清掉自动化缓存
  const invalidate = whSrc.slice(whSrc.indexOf('function invalidatePanelBagCache()'));
  assert.ok(invalidate.slice(0, 500).includes('automationBagCache = null'), '背包变更后自动化缓存未失效');
});

test('C2 自动化缓存不改变面板缓存语义（两者独立）', () => {
  const whSrc = fs.readFileSync(path.join(repo, 'core/src/services/warehouse.js'), 'utf8');
  // 面板缓存仍是 60s，自动化缓存是 5s，两者是两套独立机制
  assert.ok(whSrc.includes('const BAG_PANEL_CACHE_MS = 60 * 1000'), '面板缓存窗口缺失');
  assert.ok(whSrc.includes('const AUTOMATION_BAG_CACHE_MS = 5 * 1000'), '自动化缓存窗口缺失');
  assert.ok(whSrc.includes('let automationBagCache = null;'), '自动化缓存变量缺失');
  // 上游把面板缓存抽到 commerce-panels 的 createPanelCache；仍是独立于自动化缓存的面板实例
  assert.ok(whSrc.includes('createPanelCache('), '面板缓存实例缺失');
  assert.ok(whSrc.includes('panelBag.read('), '面板缓存读取未走 panelBag');
});
