/**
 * 重点好友上线 → 立即触发巡查（2026-11-29）。
 *
 * 背景：重点监控的偷菜调度按「作物成熟时刻」排程，与好友是否在线无关；
 * bot 主循环在无成熟任务时会歇息几分钟到几十分钟，好友恰在此窗口上线时
 * 只能等下一次轮询才发现。在线自动捣乱（friend-auto-bad）已有
 * 「上线证据 → 秒级响应」的完整订阅机制，本模块把同一条证据流接到
 * 重点名单的巡田拉近上：好友上线（at_home / presence_online /
 * social_item_placed 任一在线源）即把该好友的巡田拉到 ~300ms 后，
 * 端到端「上线→进门」压到 1 秒级。
 *
 * 与 auto-bad 的区别：auto-bad 上线即出手放虫放草；本模块不新增任何
 * 游戏动作，只是把既有的巡田循环「叫醒」——进门仍走统一 tick 与
 * 请求治理预算，不在回调里直接发请求（避免预算外并发）。
 *
 * 生命周期：start/stop 与 worker 启停绑定；重复 start 幂等。
 */
let unsubscribe = null;
let armed = false;
// 最近一次唤醒时间（诊断/防抖：同一好友 30s 内重复上线证据不再重复拉近）
const lastWakeAt = new Map();
const WAKE_DEDUP_MS = 30_000;

function startOnlineWake() {
  if (armed) return;
  const activity = require('./friend-activity');
  const { pullWatchlistPollToNow } = require('./friend-orchestrator');
  const { getWatchlistFriendGids } = require('../models/store');
  armed = true;
  unsubscribe = activity.onOnlineEvidence((gid, at, source) => {
    if (!armed) return;
    const id = Number(gid) || 0;
    if (!id) return;
    // 只对重点名单好友生效（名单为空时不过滤——面板场景由调用方保证）
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    const watchlist = getWatchlistFriendGids(accountId);
    if (Array.isArray(watchlist) && watchlist.length > 0 && !watchlist.map(Number).includes(id)) return;
    const now = Date.now();
    const prev = lastWakeAt.get(id) || 0;
    if (now - prev < WAKE_DEDUP_MS) return;
    lastWakeAt.set(id, now);
    // 把该好友的巡田拉近到 300ms 后（与 lands_push 推送同款手感）
    pullWatchlistPollToNow(id, 300);
    try {
      require('../utils/utils').log('好友', `上线唤醒巡田：${activity.resolveFriendDisplayName(id) || `GID:${id}`}（${source}）`, {
        module: 'friend', event: 'watchlist_online_wake', result: 'action', friendGid: id, source,
      });
    } catch { /* 日志失败不影响唤醒 */ }
  });
}

function stopOnlineWake() {
  armed = false;
  if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  lastWakeAt.clear();
}

function isOnlineWakeArmed() { return armed; }
function lastWakeAtForTests() { return new Map(lastWakeAt); }
function resetForTest() { stopOnlineWake(); }

module.exports = {
  startOnlineWake,
  stopOnlineWake,
  isOnlineWakeArmed,
  lastWakeAtForTests,
  resetForTest,
  WAKE_DEDUP_MS,
};
