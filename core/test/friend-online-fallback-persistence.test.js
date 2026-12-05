// 回归：服务端推算段必须逐条留存，不能被最新服务端窗口覆盖。
// 场景：bot 两次都没在场（服务端窗口滚动），两条推算记录都要在。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const origDir = process.env.FARM_DATA_DIR;
const origAccount = process.env.FARM_ACCOUNT_ID;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'friend-online-fallback-persist-'));
process.env.FARM_DATA_DIR = tmp;
process.env.FARM_ACCOUNT_ID = 'fallback-persist-test';

const modulePath = require.resolve('../src/services/friend-online-history');
delete require.cache[modulePath];
const hist = require(modulePath);
const fb = require('../src/services/friend-online-history-fallback');

test.after(() => {
  if (origDir === undefined) delete process.env.FARM_DATA_DIR; else process.env.FARM_DATA_DIR = origDir;
  if (origAccount === undefined) delete process.env.FARM_ACCOUNT_ID; else process.env.FARM_ACCOUNT_ID = origAccount;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const now = 1_700_100_000_000;

test('服务端窗口滚动：第二条推算记录不会覆盖第一条', () => {
  hist.resetForTest();
  // 固定裁剪时钟到测试基准 now：resetForTest 会把 nowFn 重置成真实
  // Date.now()，若不固定，noteServerFallback 内部 pruneItems 用真实当前
  // 时间裁剪，2023 年基准的推算段会被 31 天保留期裁光，读回为 0。
  hist.setRetentionClock(() => now);
  // 第一次读：服务端窗口是 1 小时前
  const win1 = { gid: 777, lastLoginAt: now - 7_200_000, activeSource: 'last_online', activeAt: now - 7_200_000 + 600_000, online: false };
  const r1 = fb.recordServerFallbacks([win1], {}, now, hist);
  assert.equal(r1.length, 1, '第一次应记录一段');

  // 第二次读：服务端窗口已滚到最新（好友又上线了）
  const win2 = { gid: 777, lastLoginAt: now - 3_600_000, activeSource: 'last_online', activeAt: now - 3_600_000 + 900_000, online: false };
  const r2 = fb.recordServerFallbacks([win2], {}, now, hist);
  assert.equal(r2.length, 1, '第二次应记录新的一段');

  const h = hist.getHistory(777, now);
  assert.equal(h.items.length, 2, '两段推算都要保留');
  assert.equal(h.totalCount, 2);
  const serverSegments = h.items.filter(s => s.source === 'server_fallback');
  assert.equal(serverSegments.length, 2);
  // 最近在上
  assert.ok(h.items[0].onAt > h.items[1].onAt);
});

test('推算段落盘后冷启动仍读回（重启不丢）', () => {
  const file = hist._disk.diskFilePath('fallback-persist-test');
  assert.ok(fs.existsSync(file), '应已落盘');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const row = raw.sessions.find(s => s.gid === 777);
  assert.ok(row, '落盘含该 gid');
  assert.equal(row.state.serverItems.length, 2, '推算段持久化两段');

  // 模拟 worker 重启：清内存
  hist.resetForTest();
  // 固定裁剪时钟到测试基准 now：resetForTest 会把 nowFn 重置成真实
  // Date.now()，若不固定，noteServerFallback 内部 pruneItems 用真实当前
  // 时间裁剪，2023 年基准的推算段会被 31 天保留期裁光，读回为 0。
  hist.setRetentionClock(() => now);
  const h = hist.getHistory(777, now);
  assert.equal(h.items.length, 2, '冷启动读回两段');
});

test('同一服务端窗口重复读不重复记录（幂等）', () => {
  const win = { gid: 777, lastLoginAt: now - 7_200_000, activeSource: 'last_online', activeAt: now - 7_200_000 + 600_000, online: false };
  const again = fb.recordServerFallbacks([win], {}, now, hist);
  assert.equal(again.length, 0, '同窗口不重复记录');
  const h = hist.getHistory(777, now);
  assert.equal(h.items.length, 2, '总数不变');
});

test('实时会话覆盖服务端窗口时不留推算段', () => {
  hist.resetForTest();
  // 固定裁剪时钟到测试基准 now：resetForTest 会把 nowFn 重置成真实
  // Date.now()，若不固定，noteServerFallback 内部 pruneItems 用真实当前
  // 时间裁剪，2023 年基准的推算段会被 31 天保留期裁光，读回为 0。
  hist.setRetentionClock(() => now);
  const login = now - 3_600_000;
  const off = login + 900_000;
  // 实时会话已覆盖该窗口
  hist.noteOnline(888, login, 'at_home');
  hist.noteOffline(888, off, 'at_home');
  const win = { gid: 888, lastLoginAt: login, activeSource: 'last_online', activeAt: off, online: false };
  const recorded = fb.recordServerFallbacks([win], hist.getHistoryFor([888]), now, hist);
  assert.equal(recorded.length, 0, '被实时覆盖不记录推算段');
  const h = hist.getHistory(888, now);
  assert.equal(h.items.length, 1, '只有实时段');
  assert.equal(h.items[0].source, 'at_home');
});

test('实时与留存推算段合并展示，来源标记正确', () => {
  hist.resetForTest();
  // 固定裁剪时钟到测试基准 now：resetForTest 会把 nowFn 重置成真实
  // Date.now()，若不固定，noteServerFallback 内部 pruneItems 用真实当前
  // 时间裁剪，2023 年基准的推算段会被 31 天保留期裁光，读回为 0。
  hist.setRetentionClock(() => now);
  const t0 = now - 100_000;
  hist.noteOnline(999, t0, 'at_home');
  hist.noteOffline(999, t0 + 50_000, 'at_home');
  // 服务端给一个更早的、与实时不相交的窗口
  const win = { gid: 999, lastLoginAt: now - 3_600_000, activeSource: 'last_online', activeAt: now - 3_600_000 + 300_000, online: false };
  fb.recordServerFallbacks([win], {}, now, hist);
  const merged = fb.mergeWithServerEvidence(hist.getHistoryFor([999]), [win], now);
  assert.equal(merged[999].items.length, 2, '实时1+推算1');
  assert.equal(merged[999].evidence, 'realtime+server_fallback');
  assert.equal(merged[999].items.filter(s => s.source === 'server_fallback').length, 1);
});
