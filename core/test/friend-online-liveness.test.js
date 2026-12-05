// 回归：好友在线实时活性探测 —— 在途会话的活性复核与闭合决策。
const test = require('node:test');
const assert = require('node:assert/strict');
const liveness = require('../src/services/friend-online-liveness');

const { classifyLiveness, probeInFlight } = liveness;

test('classifyLiveness：服务端 last_online 证据判定离线', () => {
  const now = 1_700_000_000_000;
  const friend = { activeSource: 'last_online', activeAt: now - 60_000, online: false };
  assert.equal(classifyLiveness(friend, now), 'offline');
});

test('classifyLiveness：activeSource 为 offline 且有过去时刻判定离线', () => {
  const now = 1_700_000_000_000;
  const friend = { activeSource: 'offline', activeAt: now - 10_000 };
  assert.equal(classifyLiveness(friend, now), 'offline');
});

test('classifyLiveness：online=true 判定在线', () => {
  const now = 1_700_000_000_000;
  assert.equal(classifyLiveness({ online: true }, now), 'online');
});

test('classifyLiveness：无证据判定 unknown', () => {
  const now = 1_700_000_000_000;
  assert.equal(classifyLiveness({ activeSource: 'at_home' }, now), 'unknown');
  assert.equal(classifyLiveness(null, now), 'unknown');
  assert.equal(classifyLiveness({}, now), 'unknown');
});

test('classifyLiveness：last_online 时刻在未来不判离线（异常值忽略）', () => {
  const now = 1_700_000_000_000;
  const friend = { activeSource: 'last_online', activeAt: now + 10_000 };
  assert.equal(classifyLiveness(friend, now), 'unknown');
});

test('probeInFlight：明确离线 → 立即闭合，offAt 取服务端离线时刻', () => {
  const now = 1_700_000_000_000;
  const inFlight = [{ gid: 1, curOnAt: now - 300_000, curSource: 'at_home' }];
  const snapshots = { 1: { activeSource: 'last_online', activeAt: now - 60_000, online: false } };
  const actions = probeInFlight(inFlight, snapshots, now);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].gid, 1);
  assert.equal(actions[0].reason, 'liveness_offline');
  assert.equal(actions[0].offAt, now - 60_000, '取服务端权威离线时刻');
});

test('probeInFlight：明确在线 → 保持，不产生动作', () => {
  const now = 1_700_000_000_000;
  const inFlight = [{ gid: 2, curOnAt: now - 60_000, curSource: 'at_home' }];
  const snapshots = { 2: { online: true } };
  const actions = probeInFlight(inFlight, snapshots, now);
  assert.equal(actions.length, 0);
});

test('probeInFlight：无证据 + 停滞超时 → 闭合，offAt 为上线边沿+staleMs', () => {
  const now = 1_700_000_000_000;
  const staleMs = 10 * 60 * 1000;
  const inFlight = [{ gid: 3, curOnAt: now - 20 * 60 * 1000, curSource: 'at_home' }];
  const snapshots = { 3: { activeSource: 'at_home' } }; // 无新鲜在线证据
  const actions = probeInFlight(inFlight, snapshots, now, { staleMs });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].reason, 'liveness_stale');
  assert.equal(actions[0].offAt, (now - 20 * 60 * 1000) + staleMs);
});

test('probeInFlight：无证据但未超时 → 不闭合（给 bot 留抓边沿的时间）', () => {
  const now = 1_700_000_000_000;
  const staleMs = 10 * 60 * 1000;
  const inFlight = [{ gid: 4, curOnAt: now - 2 * 60 * 1000, curSource: 'at_home' }];
  const snapshots = { 4: { activeSource: 'at_home' } };
  const actions = probeInFlight(inFlight, snapshots, now, { staleMs });
  assert.equal(actions.length, 0);
});

test('probeInFlight：offAt 不得早于上线边沿（服务端离线时刻早于上线时兜底）', () => {
  const now = 1_700_000_000_000;
  const inFlight = [{ gid: 5, curOnAt: now - 100_000, curSource: 'at_home' }];
  // 服务端离线时刻早于上线边沿（异常数据），offAt 取上线边沿兜底
  const snapshots = { 5: { activeSource: 'last_online', activeAt: now - 200_000, online: false } };
  const actions = probeInFlight(inFlight, snapshots, now);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].offAt, now - 100_000, '不早于上线边沿');
});

test('probeInFlight：混合场景——在线保持、离线闭合、停滞超时闭合', () => {
  const now = 1_700_000_000_000;
  const staleMs = 10 * 60 * 1000;
  const inFlight = [
    { gid: 10, curOnAt: now - 60_000, curSource: 'at_home' },   // 在线
    { gid: 11, curOnAt: now - 300_000, curSource: 'at_home' },   // 离线（服务端证据）
    { gid: 12, curOnAt: now - 30 * 60 * 1000, curSource: 'at_home' }, // 停滞超时
  ];
  const snapshots = {
    10: { online: true },
    11: { activeSource: 'last_online', activeAt: now - 60_000, online: false },
    12: { activeSource: 'at_home' },
  };
  const actions = probeInFlight(inFlight, snapshots, now, { staleMs });
  assert.equal(actions.length, 2, '在线的不闭合，离线与停滞超时的各闭合一个');
  const closed = actions.map(a => a.gid).sort();
  assert.deepEqual(closed, [11, 12]);
  const reasons = Object.fromEntries(actions.map(a => [a.gid, a.reason]));
  assert.equal(reasons[11], 'liveness_offline');
  assert.equal(reasons[12], 'liveness_stale');
});

test('probeInFlight：非在途会话（curOnAt=0）被跳过', () => {
  const now = 1_700_000_000_000;
  const inFlight = [{ gid: 20, curOnAt: 0, curSource: '' }];
  const actions = probeInFlight(inFlight, { 20: { online: true } }, now);
  assert.equal(actions.length, 0);
});

test('probeInFlight：空输入返回空动作', () => {
  const now = 1_700_000_000_000;
  assert.deepEqual(probeInFlight([], {}, now), []);
  assert.deepEqual(probeInFlight(null, null, now), []);
});
