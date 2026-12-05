// 回归：重点监控好友在线会话历史 —— 上线/下线边沿→会话记录→时长计算。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const hist = require('../src/services/friend-online-history');

test('上线→下线生成一段会话，时长正确', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 200_000); // 裁剪基准对齐造数时间，避免历史时间戳被 31 天保留期误裁
  assert.equal(hist.noteOnline(123, t0, 'presence_online'), true);
  assert.equal(hist.noteOnline(123, t0 + 100, 'at_home'), false, '已在会话中的重复上线应被忽略');
  assert.equal(hist.noteOffline(123, t0 + 90_000, 'last_online'), true);
  const h = hist.getHistory(123, t0 + 90_000);
  assert.equal(h.online, false);
  assert.equal(h.items.length, 1);
  assert.equal(h.items[0].onAt, t0);
  assert.equal(h.items[0].offAt, t0 + 90_000);
  assert.equal(h.items[0].durationMs, 90_000);
  assert.equal(h.totalCount, 1);
  assert.equal(h.totalMs, 90_000);
});

test('仍在线会话用 now 计算当前时长', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.noteOnline(456, t0, 'at_home');
  const h = hist.getHistory(456, t0 + 30_000);
  assert.equal(h.online, true);
  assert.equal(h.since, t0);
  assert.equal(h.currentMs, 30_000);
  assert.equal(h.totalCount, 1);
  assert.equal(h.totalMs, 30_000);
});

test('无在途会话的下线边沿被忽略', () => {
  hist.resetForTest();
  assert.equal(hist.noteOffline(789, 1_700_000_000_000), false);
  assert.equal(hist.getHistory(789).items.length, 0);
});

test('每段会话独立，最近在上；今日计数累加', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 200_000);
  hist.noteOnline(1, t0); hist.noteOffline(1, t0 + 10_000);
  hist.noteOnline(1, t0 + 20_000); hist.noteOffline(1, t0 + 35_000);
  const h = hist.getHistory(1, t0 + 40_000);
  assert.equal(h.items.length, 2);
  assert.equal(h.items[0].onAt, t0 + 20_000, '最近一段排在最前');
  assert.equal(h.todayCount, 2);
  assert.equal(h.todayMs, 25_000);
});

test('批量查询与 per-gid 隔离', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 200_000);
  hist.noteOnline(11, t0); hist.noteOffline(11, t0 + 5_000);
  hist.noteOnline(22, t0); hist.noteOffline(22, t0 + 7_000);
  const all = hist.getHistoryFor([11, 22, 33], t0 + 10_000);
  assert.equal(all[11].totalMs, 5_000);
  assert.equal(all[22].totalMs, 7_000);
  assert.equal(all[33].totalCount, 0);
});

test('接线：边沿检测在 notePresenceFromBatch / noteAtHomeEdge 调用历史模块', () => {
  const fa = fs.readFileSync(path.join(__dirname, '../src/services/friend-activity.js'), 'utf8');
  assert.match(fa, /friend-online-history/, 'friend-activity 应引入在线历史模块');
  assert.match(fa, /noteOnline/, '上线边沿应写历史');
  assert.match(fa, /noteOffline/, '下线边沿应写历史');
});

test('接线：worker 暴露 getFriendOnlineHistory RPC', () => {
  const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  assert.match(worker, /case 'getFriendOnlineHistory'/, 'worker RPC switch 应有该 case');
});

test('接线：controller 暴露 /api/friend-online-history 端点', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../src/controllers/admin-friend-routes.js'), 'utf8');
  assert.match(routes, /\/api\/friend-online-history/, 'controller 应注册历史端点');
});

test('listKnownGids：返回本地已有历史的 gid，名单清空后历史仍可定位', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 200_000);
  hist.noteOnline(111, t0); hist.noteOffline(111, t0 + 5_000);
  hist.noteOnline(222, t0); hist.noteOffline(222, t0 + 7_000);
  const known = hist.listKnownGids().sort((a, b) => a - b);
  assert.deepEqual(known, [111, 222], '应返回全部有历史的 gid');
  // 模拟"重点名单被清空"：调用方不再传任何 gid，靠 listKnownGids 兜底仍能读回
  const recovered = hist.getHistoryFor(hist.listKnownGids(), t0 + 10_000);
  assert.equal(recovered[111].totalMs, 5_000);
  assert.equal(recovered[222].totalMs, 7_000);
  hist.resetForTest();
  assert.deepEqual(hist.listKnownGids(), [], '清空后应为空');
});

test('接线：worker 读取时取请求 gid 与本地已知 gid 的并集（名单清空不丢历史）', () => {
  const worker = fs.readFileSync(path.join(__dirname, '../src/core/worker.js'), 'utf8');
  assert.match(worker, /listKnownGids/, 'worker 应调用 listKnownGids 兜底');
  assert.match(worker, /new Set\(\[\.\.\.requested, \.\.\.history\.listKnownGids\(\)\]\)/, '应取请求 gid 与已知 gid 的并集');
});

test('保留期：超过 31 天的会话被裁掉，31 天内的保留', () => {
  hist.resetForTest();
  const now = Date.now();
  // 注入固定时钟，使裁剪基准与造数基准一致（真实时钟会让历史回放时间戳误判）
  hist.setRetentionClock(() => now);
  const day = 24 * 60 * 60 * 1000;
  // 40 天前的段：应被裁
  hist.noteOnline(5, now - 40 * day); hist.noteOffline(5, now - 40 * day + 60_000);
  // 20 天前的段：应保留
  hist.noteOnline(5, now - 20 * day); hist.noteOffline(5, now - 20 * day + 60_000);
  // 刚结束的段：应保留
  hist.noteOnline(5, now - 120_000); hist.noteOffline(5, now - 60_000);
  const h = hist.getHistory(5, now);
  assert.equal(h.items.length, 2, '只保留 31 天内的两段');
  assert.ok(h.items.every(it => it.offAt >= now - 31 * day), '保留的段都在 31 天内');
  hist.resetForTest();
});

test('推算段与在途真实段重叠时被过滤（不出现"推算段已下线、真实段还在线"）', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 200_000); // 裁剪基准对齐造数时间
  // 在途真实段：从 t0 上线，未下线（仍在线）
  hist.noteOnline(999, t0, 'at_home');
  // 推算段：从 t0-150s 到 t0+91s，终点晚于在途段起点 → 与在途段重叠
  // （复现线上真实数据：推算段 10:05:38→10:08:41，在途真实段 10:07:10 上线）
  hist.noteServerFallback(999, t0 - 150_000, t0 + 91_000, 241_000);
  const h = hist.getHistory(999, t0 + 200_000);
  assert.equal(h.online, true, '在途真实段仍在线');
  assert.equal(h.since, t0, '在线起点取真实段');
  // 推算段与在途真实段重叠，必须被过滤：items（已闭合段）里没有推算段，
  // 在途段单独记在 curOnAt（体现为 online=true、totalCount=1）
  assert.equal(h.items.length, 0, '重叠的推算段被过滤，items 里无推算段');
  assert.equal(h.items.some(it => it.source === 'server_fallback'), false, '推算段不应出现在合并结果里');
  assert.equal(h.totalCount, 1, '在途真实段计入总段数');
});

test('推算段与已闭合真实段重叠时被过滤，与在途段不重叠则保留', () => {
  hist.resetForTest();
  const t0 = 1_700_000_000_000;
  hist.setRetentionClock(() => t0 + 400_000);
  // 已闭合真实段：t0 → t0+50s
  hist.noteOnline(888, t0, 'at_home');
  hist.noteOffline(888, t0 + 50_000, 'last_online');
  // 推算段 A：与已闭合段重叠（t0+10s → t0+60s），应被过滤
  hist.noteServerFallback(888, t0 + 10_000, t0 + 60_000, 50_000);
  // 推算段 B：在已闭合段之后、在途段之前（t0+120s → t0+180s），不重叠，应保留
  hist.noteServerFallback(888, t0 + 120_000, t0 + 180_000, 60_000);
  const h = hist.getHistory(888, t0 + 400_000);
  assert.equal(h.online, false, '无在途段');
  // 合并结果：已闭合真实段 + 推算段 B（推算段 A 被过滤）
  assert.equal(h.items.length, 2, '重叠推算段被过滤，不重叠的保留');
  assert.equal(h.items.filter(it => it.source === 'server_fallback').length, 1, '只保留不重叠的推算段');
});
