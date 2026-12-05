/**
 * 好友在线实时活性探测（零依赖纯逻辑，可测）。
 *
 * 背景：在线判定靠边沿（noteOnline/noteOffline），下线边沿是被动触发——
 * 只有 bot 主动查询并抓到明确离线信号时才闭合会话。好友实际离线但 bot 没查，
 * curOnAt 不归零，"在线中"一直挂着、时长虚增（假在线）。at_home 也不是心跳，
 * bot 不进他农场后信号就停滞。
 *
 * 本模块给在途会话（curOnAt>0）加一条独立活性通道：定期用好友快照的活跃证据
 * 复核每个在途会话是否仍然在线，结论分三档：
 *   - online ：快照明确在线（online=true）→ 保持会话
 *   - offline：快照明确离线（last_online/offline 证据且有有效时刻）→ 立即闭合
 *   - unknown：无新鲜证据 → 在途会话停滞超过 staleMs 则判离线闭合（消除停滞边沿）
 *
 * 纯函数：不发 RPC、不写历史，只返回需要闭合的动作，由调用方（worker 定时器）
 * 执行 noteOffline。这样逻辑可单测、可独立验证，I/O 留在 worker。
 */

function toMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 秒级 epoch (<1e12) 转毫秒；异常值忽略
  if (n < 1_000_000_000) return 0;
  return n < 100_000_000_000 ? n * 1000 : n;
}

/**
 * 判断好友快照的活性结论。
 * @returns {'online'|'offline'|'unknown'}
 */
function classifyLiveness(friend, now) {
  if (!friend) return 'unknown';
  // 明确离线：服务端下发的 last_online 证据（activeSource 为 last_online/offline
  // 且 activeAt 是有效的过去时刻）。这是服务端权威离线时刻，优先判定。
  const src = String(friend.activeSource || '');
  if (/last_online|offline/i.test(src)) {
    const off = toMs(friend.activeAt);
    if (off > 0 && off <= now) return 'offline';
  }
  // 明确在线：快照明确标记在线（证据层由 at_home/presence 等确认后置 online=true）
  if (friend.online === true) return 'online';
  // 其余：无新鲜证据，交由停滞超时判定
  return 'unknown';
}

/**
 * 对一批在途会话做活性复核，返回需要 noteOffline 闭合的动作。
 *
 * @param {Array} inFlight - [{ gid, curOnAt, curSource }] 在途会话
 * @param {Object} snapshots - gid -> 好友快照（含 online/activeAt/activeSource）
 * @param {number} now
 * @param {Object} opts
 *   - staleMs: 活性停滞超时。在途会话距上线边沿超过该值且无新鲜在线证据 → 闭合。
 *     默认 10 分钟：给 bot 留时间自然抓到离线边沿，同时消除真正停滞的假在线。
 * @returns {Array} [{ gid, offAt, reason }]，reason 为 liveness_offline / liveness_stale
 */
function probeInFlight(inFlight, snapshots, now = Date.now(), opts = {}) {
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : 10 * 60 * 1000;
  const actions = [];
  for (const s of Array.isArray(inFlight) ? inFlight : []) {
    const gid = Number(s && s.gid);
    if (!Number.isFinite(gid) || gid <= 0) continue;
    const curOnAt = Number(s && s.curOnAt) || 0;
    if (curOnAt <= 0) continue; // 不在途，跳过
    const friend = (snapshots || {})[gid] || (snapshots || {})[String(gid)];
    const verdict = classifyLiveness(friend, now);
    if (verdict === 'offline') {
      // 服务端权威离线时刻，但不得早于上线边沿
      const offAt = Math.max(toMs(friend.activeAt) || now, curOnAt);
      actions.push({ gid, offAt, reason: 'liveness_offline' });
    } else if (verdict === 'unknown') {
      // 无新鲜在线证据：在途会话停滞超过 staleMs → 判离线闭合
      if (now - curOnAt > staleMs) {
        actions.push({ gid, offAt: curOnAt + staleMs, reason: 'liveness_stale' });
      }
    }
    // online → 保持，不动作
  }
  return actions;
}

module.exports = {
  toMs,
  classifyLiveness,
  probeInFlight,
};
