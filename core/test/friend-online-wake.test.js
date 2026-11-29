// 回归：重点好友上线 → 巡田拉近唤醒。
// 模块内部依赖 orchestrator/store，用接线断言 + 注入 stub 验证行为。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('接线：orchestrator 启动/停止时挂载/卸载在线唤醒', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/friend-orchestrator.js'), 'utf8');
  assert.match(src, /friend-online-wake'\)\.startOnlineWake\(\)/, '启动应挂载在线唤醒');
  assert.match(src, /friend-online-wake'\)\.stopOnlineWake\(\)/, '停止应卸载在线唤醒');
});

test('唤醒行为：名单内好友上线触发拉近、30s 去重、名单外忽略', async () => {
  const modulePath = require.resolve('../src/services/friend-online-wake');
  delete require.cache[modulePath];
  const wake = require(modulePath);
  const calls = [];
  let listener = null;
  // stub 依赖：activity 提供 onOnlineEvidence 与名单显示；orchestrator/store 用注入
  const activity = require('../src/services/friend-activity');
  const origOn = activity.onOnlineEvidence;
  const origName = activity.resolveFriendDisplayName;
  activity.onOnlineEvidence = fn => { listener = fn; return () => { listener = null; }; };
  activity.resolveFriendDisplayName = gid => `好友${gid}`;
  const orch = require('../src/services/friend-orchestrator');
  const origPull = orch.pullWatchlistPollToNow;
  orch.pullWatchlistPollToNow = (gid, delay) => calls.push({ gid, delay });
  const store = require('../src/models/store');
  const origGet = store.getWatchlistFriendGids;
  store.getWatchlistFriendGids = () => [123];

  try {
    wake.startOnlineWake();
    assert.ok(listener, '应已订阅在线证据');
    listener(123, Date.now(), 'at_home');            // 名单内 → 拉近
    listener(123, Date.now() + 1000, 'at_home');     // 30s 内重复 → 去重
    listener(456, Date.now() + 2000, 'presence_online'); // 名单外 → 忽略
    assert.equal(calls.length, 1, '只唤醒一次');
    assert.deepEqual(calls[0], { gid: 123, delay: 300 });

    wake.stopOnlineWake();
    const callsAfter = calls.length;
    if (listener) listener(123, Date.now() + 5000, 'at_home');
    assert.equal(calls.length, callsAfter, 'stop 后不再唤醒');
  } finally {
    activity.onOnlineEvidence = origOn;
    activity.resolveFriendDisplayName = origName;
    orch.pullWatchlistPollToNow = origPull;
    store.getWatchlistFriendGids = origGet;
    wake.resetForTest();
  }
});
