
// Persistent-session async operation tracking.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  getTaskInfo = require('./business-state').wrapBusinessFunction('services/task.js:getTaskInfo', getTaskInfo);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  claimTaskReward = require('./business-state').wrapBusinessFunction('services/task.js:claimTaskReward', claimTaskReward);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  claimDailyReward = require('./business-state').wrapBusinessFunction('services/task.js:claimDailyReward', claimDailyReward);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  readIllustratedLevels = require('./business-state').wrapBusinessFunction('services/task.js:readIllustratedLevels', readIllustratedLevels);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndClaimActives = require('./business-state').wrapBusinessFunction('services/task.js:checkAndClaimActives', checkAndClaimActives);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndClaimIllustratedRewards = require('./business-state').wrapBusinessFunction('services/task.js:checkAndClaimIllustratedRewards', checkAndClaimIllustratedRewards);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  doClaim = require('./business-state').wrapBusinessFunction('services/task.js:doClaim', doClaim);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  claimTasksFromList = require('./business-state').wrapBusinessFunction('services/task.js:claimTasksFromList', claimTasksFromList);
  // eslint-disable-next-line no-func-assign -- Preserve the hoisted function and its existing recursive callers.
  checkAndClaimTasks = require('./business-state').wrapBusinessFunction('services/task.js:checkAndClaimTasks', checkAndClaimTasks);
}
/**
 * 任务系统服务 - 每日任务、成长任务、活跃奖励自动领取
 *
 * 功能：
 * - 扫描并领取每日/成长/主线任务
 * - 处理每日/每周活跃奖励
 * - 核对并领取作物与变异图鉴的等级奖励
 * - 响应任务推送通知进行实时领取
 */
const { isAutomationOn, getPauseRemainMs } = require('../models/store');
const { sendMsgAsync, isConnected, networkEvents } = require('../utils/network');
const { types } = require('../utils/proto');
const { toLong, toNum, log, logWarn, sleep } = require('../utils/utils');
const { createScheduler } = require('./scheduler');
const { recordOperation } = require('./stats');
const { getItemById } = require('../config/gameConfig');
const { registerTaskTarget, clearTaskSeedTarget } = require('./task-seed-target');
const { summarizeRewards } = require('./item-amounts');

// ---- 状态 ----

let checking = false;
let books = {};
let pendingTaskClaim = null;
let taskSystemInitialized = false;
let taskClaimDoneDateKey = '';
let taskClaimLastAt = 0;

const taskScheduler = createScheduler('task');

// 时区偏移（UTC+8）
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

// ---- 日期工具（使用服务器时间 UTC+8） ----

function getDateKey() {
  const { getServerTimeSec } = require('../utils/utils');
  const serverSec = getServerTimeSec();
  const timestampMs = serverSec > 0 ? serverSec * 1000 : Date.now();
  const date = new Date(timestampMs + UTC8_OFFSET_MS);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ---- 错误判断 ----

/**
 * 判断是否为瞬时网络错误（可忽略不报警）
 */
function isTransientError(err) {
  const msg = String(err && err.message || '');
  if (!msg) return false;
  return [
    '连接未打开',
    '请求超时',
    '请求已中断',
    '连接关闭',
    '发送失败',
    '请求队列已满',
  ].some((keyword) => msg.includes(keyword));
}

// ---- RPC 调用 ----

async function getTaskInfo() {
  const request = types.TaskInfoRequest.encode(
    types.TaskInfoRequest.create({})
  ).finish();
  const { body } = await sendMsgAsync('gamepb.taskpb.TaskService', 'TaskInfo', request);
  const reply = types.TaskInfoReply.decode(body);
  if (reply.task_info) reply.task_info = farmTasks(reply.task_info);
  return reply;
}

// A late scene notification can arrive after the farm has already been restored.
function farmTasks(info) {
  const keep = task => ![7, 8, 9].includes(toNum(task.task_type));
  const groups = ['daily_tasks', 'growth_tasks', 'tasks'];
  if (!groups.some(k => info[k]?.some(task => !keep(task)))) return info;
  const farm = { ...info, actives: [] };
  for (const key of groups) farm[key] = (info[key] || []).filter(keep);
  return farm;
}

async function claimTaskReward(taskId, doShared = false) {
  const request = types.ClaimTaskRewardRequest.encode(
    types.ClaimTaskRewardRequest.create({ id: toLong(taskId), do_shared: doShared })
  ).finish();
  const { body } = await sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimTaskReward', request);
  return types.ClaimTaskRewardReply.decode(body);
}

/**
 * 领取活跃奖励（日活跃/周活跃）
 */
async function claimDailyReward(type, pointIds) {
  if (!types.ClaimDailyRewardRequest || !types.ClaimDailyRewardReply) {
    return { items: [] };
  }
  const request = types.ClaimDailyRewardRequest.encode(
    types.ClaimDailyRewardRequest.create({
      type: Number(type) || 0,
      point_ids: (pointIds || []).map((id) => toLong(id)),
    })
  ).finish();
  const { body } = await sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimDailyReward', request);
  return types.ClaimDailyRewardReply.decode(body);
}

async function readIllustratedLevels(type, claim = false) {
  if (type !== 1 && type !== 2) throw new Error('农场图鉴类型无效');
  const request = types.IllustratedTypeRequest.encode({ type }).finish();
  const { body } = await sendMsgAsync('gamepb.illustratedpb.IllustratedService',
    claim ? 'ClaimAllRewardsV2' : 'GetIllustratedLevelListV2', request, 20000,
    // 无可领/等级未达等业务拒绝属预期结果，不计入异常降速阈值；网络错误仍照常计入。
    { breakerExemptBusinessError: true });
  return (claim ? types.ClaimAllRewardsV2Reply : types.GetIllustratedLevelListV2Reply).decode(body);
}

// ---- 任务格式化 ----

function formatTask(task, category = 'main') {
  return {
    id: toNum(task.id),
    desc: task.desc || `任务#${toNum(task.id)}`,
    category,
    progress: toNum(task.progress),
    totalProgress: toNum(task.total_progress),
    isClaimed: task.is_claimed,
    isUnlocked: task.is_unlocked,
    shareMultiple: toNum(task.share_multiple),
    rewards: (task.rewards || []).map((r) => ({
      id: toNum(r.id),
      count: toNum(r.count),
    })),
    canClaim:
      task.is_unlocked &&
      !task.is_claimed &&
      toNum(task.progress) >= toNum(task.total_progress) &&
      toNum(task.total_progress) > 0,
  };
}

/**
 * 「任务优先」：把任务列表里的"购买N个XX种子"目标登记到共享状态。
 * 每轮先清空再登记，任务完成/消失后自动让位收益策略。
 */
function syncTaskSeedTargets(taskInfo) {
  clearTaskSeedTarget();
  const groups = [
    ...(taskInfo && taskInfo.growth_tasks ? taskInfo.growth_tasks : []),
    ...(taskInfo && taskInfo.tasks ? taskInfo.tasks : []),
  ];
  for (const t of groups) {
    const progress = toNum(t && t.progress);
    const total = toNum(t && t.total_progress);
    registerTaskTarget({
      desc: t && t.desc,
      progress,
      totalProgress: total,
      taskId: toNum(t && t.id),
      isCompleted: total > 0 && progress >= total,
      isClaimed: !!(t && t.is_claimed),
    });
  }
}

/**
 * 分析任务列表，返回可领取的任务
 */
function analyzeTaskList(tasks, category = 'main') {
  const claimable = [];
  for (const task of tasks) {
    const formatted = formatTask(task, category);
    if (formatted.canClaim) claimable.push(formatted);
  }
  return claimable;
}

/**
 * 本批候选按任务ID去重：仅保留正数且安全整数的ID，同ID保留首条。
 * daily 回退与主线列表可能包含同一任务，重复领取会被服务端拒绝。
 * seen 只在本次调用内使用，不引入跨批持久去重（新快照/新日仍可正常领取）。
 */
function uniqueClaimableTasks(formattedTasks) {
  const list = Array.isArray(formattedTasks) ? formattedTasks : [];
  const seen = new Set();
  const unique = [];
  for (const task of list) {
    const id = task && task.id;
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(task);
  }
  return unique;
}

/**
 * 构建每日任务列表（回退：从 tasks + growth_tasks 中筛选 task_type=2 的）
 */
function buildDailyTasksForDebug(taskInfoRaw) {
  const info = taskInfoRaw && typeof taskInfoRaw === 'object' ? taskInfoRaw : {};
  const dailyTasks = Array.isArray(info.daily_tasks) ? info.daily_tasks : [];
  if (dailyTasks.length > 0) return dailyTasks;

  const allTasks = [
    ...(Array.isArray(info.tasks) ? info.tasks : []),
    ...(Array.isArray(info.growth_tasks) ? info.growth_tasks : []),
  ];
  return allTasks.filter((t) => toNum(t && t.task_type) === 2);
}

function summarizeDailyTaskProgress(dailyTasksRaw) {
  const dailyTasks = Array.isArray(dailyTasksRaw) ? dailyTasksRaw : [];
  const visibleTasks = dailyTasks.slice(0, 3);
  const completedCount = visibleTasks.filter((task) => {
    const progress = toNum(task && task.progress);
    const total = toNum(task && task.total_progress);
    // The server can reset progress after a reward is claimed. In that state
    // is_claimed is the authoritative completion signal.
    return !!(task && task.is_claimed) || (total > 0 && progress >= total);
  }).length;
  const visibleTarget = visibleTasks.length;

  return {
    doneToday: visibleTarget > 0 && completedCount >= visibleTarget,
    completedCount,
    // Keep the usual 3-task target when data is temporarily unavailable, but
    // never infer completion from an empty task list.
    totalCount: visibleTarget || 3,
  };
}

/**
 * 构建成长任务列表。
 * 新版服务端可能把任务统一放在 tasks 中，仅通过 task_type=1 区分。
 */
function buildGrowthTasks(taskInfoRaw) {
  const info = taskInfoRaw && typeof taskInfoRaw === 'object' ? taskInfoRaw : {};
  const growthTasks = Array.isArray(info.growth_tasks) ? info.growth_tasks : [];
  if (growthTasks.length > 0) return growthTasks;

  const tasks = Array.isArray(info.tasks) ? info.tasks : [];
  return tasks.filter((t) => toNum(t && t.task_type) === 1);
}

// ---- 活跃奖励处理 ----

/**
 * 检查并领取活跃奖励（日活跃 type=1，周活跃 type=2）
 */
async function checkAndClaimActives(actives) {
  const list = Array.isArray(actives) ? actives : [];
  let scanned = 0;
  let claimed = 0;
  let errors = 0;

  for (const active of list) {
    if (getPauseRemainMs() > 0) break;
    const type = toNum(active.type);
    const rewards = active.rewards || [];
    const pending = rewards.filter((r) => toNum(r.status) === 2); // ActiveStatus.DONE = 2
    if (!pending.length) continue;

    scanned += pending.length;
    const pointIds = pending.map((r) => toNum(r.point_id)).filter((id) => id > 0);
    if (!pointIds.length) continue;

    const label = type === 1 ? '日活跃' : type === 2 ? '周活跃' : `活跃${type}`;

    try {
      log('活跃', `${label} 发现 ${pointIds.length} 个可领取奖励`, {
        module: 'task', event: '扫描活跃奖励', result: 'ok', activeType: type, count: pointIds.length,
      });

      const result = await claimDailyReward(type, pointIds);
      const items = result.items || [];

      if (items.length > 0) {
        log('活跃', `${label} 领取: ${summarizeRewards(items, getItemById, 200)}`, {
          module: 'task', event: '领取活跃奖励', result: 'ok', activeType: type, count: items.length,
        });
      }

      claimed += pointIds.length;
      await sleep(300);
    } catch (err) {
      errors += 1;
      log('活跃', `${label} 领取失败: ${err.message}`, {
        module: 'task', event: '领取活跃奖励', result: 'error', activeType: type,
      });
    }
  }

  return { scanned, claimed, errors };
}

// ---- 图鉴奖励处理 ----

// 图鉴奖励的服务端红点通知（IllustratedRewardRedDotNotifyV2）是有值的触发源：
// 服务端只在真的有可领图鉴奖励时才推。每轮巡查都无条件读图鉴等级/领取会占用
// 60s 请求预算；这里默认只认红点推送触发 + 每 6 小时一次兜底轮询（防止推送丢失），
// 等级核对与领取回执校验交给 farm-illustrated-rewards。
let illustratedRedDotPending = false;
let illustratedLastAttemptAt = 0;
const ILLUSTRATED_FALLBACK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function onIllustratedRedDot() {
  illustratedRedDotPending = true;
  // 红点推送到达即尝试领取；失败不重试，等下一次推送或兜底轮询。
  void checkAndClaimIllustratedRewards('red_dot').catch(() => false);
}

async function checkAndClaimIllustratedRewards(trigger = 'poll') {
  const now = Date.now();
  const sinceLastAttempt = now - (illustratedLastAttemptAt || 0);
  const dueByFallback = sinceLastAttempt >= ILLUSTRATED_FALLBACK_INTERVAL_MS;
  // 红点触发不需要满足兜底间隔；兜底触发必须真的到期（或有待处理的红点）。
  if (trigger !== 'red_dot' && !illustratedRedDotPending && !dueByFallback) return false;

  const { getWs, getUserState } = require('../utils/network');
  const socket = getWs?.();
  const owner = String(getUserState?.()?.gid || '');
  if (!socket || !/^[1-9]\d*$/.test(owner)) return false;
  if (books.owner !== owner) books = { owner, crop: {}, mutant: {} };
  const scope = books;
  const day = getDateKey();
  const active = () => scope === books && isConnected() && getWs() === socket
    && String(getUserState()?.gid) === owner && isAutomationOn('task') && getPauseRemainMs() <= 0 && day === getDateKey();
  if (!active() || scope.checking || (scope.day === day && now >= scope.at && now - scope.at < 60000)) return false;
  illustratedRedDotPending = false;
  illustratedLastAttemptAt = now;
  Object.assign(scope, { day, at: now, checking: true });
  let claimed = false;
  try {
    for (const [type, key, name] of [[1, 'crop', '作物'], [2, 'mutant', '变异']]) {
      if (!active()) break;
      const state = scope[key];
      const pending = !!state.pending;
      let result;
      try {
        result = await require('./farm-illustrated-rewards').checkBook(state, {
          active, read: () => readIllustratedLevels(type), claim: () => readIllustratedLevels(type, true),
        });
      } catch (error) {
        if (active() && !state.pending && !isTransientError(error))
          logWarn('任务', name + '图鉴等级读取失败', { module: 'task', event: '图鉴查询', result: 'error', scope: key });
      }
      if (!active()) break;
      if (!pending && state.pending)
        logWarn('任务', name + '图鉴领取回执不完整，将先核对原等级', { module: 'task', event: '图鉴奖励', result: 'unknown', scope: key });
      if (!result) continue;
      if (result.reconciled) {
        log('任务', name + '图鉴原领取等级已确认', { module: 'task', event: '图鉴奖励', result: 'reconciled', scope: key });
        continue;
      }
      log('任务', name + '图鉴领取成功：' + summarizeRewards(result.items, getItemById), {
        module: 'task', event: '图鉴奖励', result: 'ok', scope: key, count: result.count,
      });
      taskClaimDoneDateKey = day;
      taskClaimLastAt = Date.now();
      recordOperation('taskClaim', 1);
      claimed = true;
    }
    return claimed;
  } finally { scope.checking = false; }
}

// ---- 任务领取 ----

/**
 * 领取单个任务
 */
async function doClaim(task) {
  try {
    if (getPauseRemainMs() > 0) return false;
    const doShare = task.shareMultiple > 1;
    const shareLabel = doShare ? ` (${task.shareMultiple}倍)` : '';
    try {
      log('任务', `正在处理任务领奖：${task.desc}`, {
        module: 'task', event: '任务领奖中', result: 'pending', taskId: task.id, automationCategory: 'task', logKind: 'progress',
      });
    } catch { /* Progress reporting cannot block the existing claim. */ }
    const result = await claimTaskReward(task.id, doShare);
    const items = result.items || [];
    const summary = items.length > 0 ? summarizeRewards(items, getItemById, 200) : '无';
    const categoryLabel =
      task.category === 'daily' ? '每日任务' :
      task.category === 'growth' ? '成长任务' : '任务';

    log('任务', `领取(${categoryLabel}): ${task.desc}${shareLabel} → ${summary}`, {
      module: 'task', event: '领取任务', result: 'ok', taskId: task.id, shared: doShare,
    });

    taskClaimDoneDateKey = getDateKey();
    taskClaimLastAt = Date.now();
    recordOperation('taskClaim', 1);
    await sleep(300);
    return true;
  } catch {
    try {
      logWarn('任务', '任务领取流程未完成，请根据后续任务状态核对结果', {
        module: 'task', event: '任务领奖异常', result: 'error', automationCategory: 'task', logKind: 'error',
      });
    } catch { /* Preserve the original failure return. */ }
    return false;
  }
}

async function claimTasksFromList(tasks) {
  if (!isAutomationOn('task')) return;
  // 消费时再按ID去重一次：兼容旧胶囊 pending 里已持久化的重复行。
  for (const task of uniqueClaimableTasks(tasks)) {
    await doClaim(task);
  }
}

// ---- 主检查流程 ----

async function checkAndClaimTasks() {
  if (checking) return;
  if (!isAutomationOn('task')) return;
  if (!isConnected()) return;
  if (getPauseRemainMs() > 0) return;

  checking = true;

  try {
    require('./automation-observability').logAutomationQuery('task', '正在查询任务列表与领取资格');
    const reply = await getTaskInfo();
    if (getPauseRemainMs() > 0) return;
    if (!reply.task_info) {
      checking = false;
      return;
    }

    const taskInfo = reply.task_info;

    // 「任务优先」：同步成长任务里的"购买N个XX种子"目标，供买种子时优先选中。
    syncTaskSeedTargets(taskInfo);

    // 收集可领取任务：三组已格式化候选合并后按任务ID去重（同ID保留首条），
    // 再从去重结果中筛出每日分类，供计数与结果日志使用。
    const dailyTasks = buildDailyTasksForDebug(taskInfo);
    const allClaimable = uniqueClaimableTasks([
      ...analyzeTaskList(dailyTasks, 'daily'),
      ...analyzeTaskList(taskInfo.growth_tasks || [], 'growth'),
      ...analyzeTaskList(taskInfo.tasks || [], 'main'),
    ]);
    const dailyClaimable = allClaimable.filter((task) => task.category === 'daily');
    if (!allClaimable.length) require('./automation-observability').logAutomationQuery('task', '任务查询完成：当前没有可领取任务');

    if (allClaimable.length > 0) {
      log('任务', `发现 ${allClaimable.length} 个可领取任务`, {
        module: 'task', event: '扫描任务', result: 'ok', count: allClaimable.length,
      });

      if (dailyClaimable.length > 0) {
        log('任务', `每日任务可领取: ${dailyClaimable.map((t) => t.desc).join('，')}`, {
          module: 'task', event: '扫描任务', result: 'ok', count: dailyClaimable.length, scope: 'daily',
        });
      }

      let dailyClaimed = 0;
      for (const task of allClaimable) {
        const success = await doClaim(task);
        if (task.category === 'daily' && success) dailyClaimed += 1;
      }

      if (dailyClaimable.length > 0 && dailyClaimed === 0) {
        log('任务', '每日任务本次未领取成功', {
          module: 'task', event: '领取任务', result: 'none', scope: 'daily',
        });
      }
    }

    // 活跃奖励
    await checkAndClaimActives(taskInfo.actives || []);
    // 图鉴奖励：红点推送触发为主，这里只做兜底轮询（内部有间隔判断，不会白发请求）。
    await checkAndClaimIllustratedRewards('poll');
  } catch (err) {
    if (isTransientError(err)) return;
    logWarn('任务', `检查任务失败: ${err.message}`, {
      module: 'task', event: '扫描任务', result: 'error',
    });
  } finally {
    checking = false;
  }
}

// ---- 推送通知处理 ----

/**
 * 响应服务端推送的任务信息通知
 */
function onTaskInfoNotify(payload) {
  if (!payload) return;
  if (!isAutomationOn('task')) return;

  payload = farmTasks(payload);
  // 「任务优先」：推送里也同步一次目标种子，实时性更好
  syncTaskSeedTargets(payload);

  const claimable = uniqueClaimableTasks([
    ...analyzeTaskList(payload.daily_tasks || [], 'daily'),
    ...analyzeTaskList(payload.growth_tasks || [], 'growth'),
    ...analyzeTaskList(payload.tasks || [], 'main'),
  ]);

  const actives = payload.actives || [];
  const hasClaimable = claimable.length > 0;

  if (!hasClaimable && actives.length === 0) return;

  if (hasClaimable) {
    log('任务', `有 ${claimable.length} 个任务可领取，准备自动领取...`, {
      module: 'task', event: '领取任务', result: 'plan', count: claimable.length,
    });
  }

  pendingTaskClaim = { hasClaimable, claimable, actives };
  taskScheduler.setTimeoutTask('task_claim_debounce', 5000, onTaskClaimTimer);
}

// ---- 生命周期 ----

function onRanchSceneRestored() {
  if (!taskSystemInitialized || !isAutomationOn('task')) return;
  taskScheduler.setTimeoutTask('ranch_task_refresh', 1500, refreshTaskAfterRanch);
}
async function refreshTaskAfterRanch() {
  if (!taskSystemInitialized || !isAutomationOn('task')) return;
  const timing = require('../utils/behavior');
  if (timing.ownHarvestIsDue() || timing.ownHarvestIsImminent(10000) || timing.stealIsDue() || timing.stealIsImminent(3000)) {
    taskScheduler.setTimeoutTask('ranch_task_refresh', 10000, refreshTaskAfterRanch); return;
  }
  await checkAndClaimTasks();
}

function initTaskSystem() {
  cleanupTaskSystem();
  taskSystemInitialized = true;
  networkEvents.on('taskInfoNotify', onTaskInfoNotify);
  networkEvents.on('ranchSceneRestored', onRanchSceneRestored);
  taskScheduler.setTimeoutTask('task_init_bootstrap', 15000, checkAndClaimTasks);
  // 兜底重试：领奖原本只在任务完成瞬间由服务端推送触发一次，若那次 RPC 恰好失败
  // （农场操作忙 / WS 重连 / 请求被治理器短暂拦截），又没有新推送，任务会永久卡在
  // "进度满但未领取"。每 90 秒重新扫描一次补领；TaskInfo 已在关键巡查白名单里
  // 豁免 budget_total，低频轮询不会打满预算。checking 锁 + preventOverlap 防重入。
  taskScheduler.setIntervalTask('task_claim_retry', 90000, checkAndClaimTasks, { runImmediately: false });
}

function cleanupTaskSystem() {
  taskSystemInitialized = false;
  pendingTaskClaim = null;
  books = { owner: books.owner, crop: { ...books.crop }, mutant: { ...books.mutant } };
  illustratedRedDotPending = false;
  illustratedLastAttemptAt = 0;
  networkEvents.off('taskInfoNotify', onTaskInfoNotify);
  networkEvents.off('ranchSceneRestored', onRanchSceneRestored);
  taskScheduler.clearAll();
  checking = false;
}

// ---- 导出 ----

module.exports = {
  checkAndClaimTasks,
  initTaskSystem,
  cleanupTaskSystem,
  claimTaskReward,
  doClaim,
  buildDailyTasksForDebug,
  buildGrowthTasks,
  summarizeDailyTaskProgress,
  // 只读原始 TaskInfo：更新证据聚合用（真实一次读取，不经 catch 伪空的概览包装）。
  getTaskInfo,

  getTaskClaimDailyState: () => ({
    key: 'task_claim',
    doneToday: taskClaimDoneDateKey === getDateKey(),
    lastClaimAt: taskClaimLastAt,
  }),

  /**
   * 获取每日任务状态（仿 App 返回格式）
   */
  getTaskDailyStateLikeApp: async () => {
    try {
      const reply = await getTaskInfo();
      const taskInfo = (reply && reply.task_info) ? reply.task_info : {};
      const dailyTasks = buildDailyTasksForDebug(taskInfo);
      const progressSummary = summarizeDailyTaskProgress(dailyTasks);

      const unlocked = dailyTasks.filter((t) => {
        const isUnlocked = !!(t && t.is_unlocked);
        const isClaimed = !!(t && t.is_claimed);
        const total = toNum(t && t.total_progress);
        return isUnlocked && !isClaimed && total > 0;
      });

      const claimable = analyzeTaskList(dailyTasks, 'daily');

      return {
        key: 'task_claim',
        doneToday: progressSummary.doneToday,
        lastClaimAt: taskClaimLastAt,
        claimableCount: claimable.length,
        pendingCount: unlocked.length,
        completedCount: progressSummary.completedCount,
        totalCount: progressSummary.totalCount,
      };
    } catch {
      return {
        key: 'task_claim',
        doneToday: false,
        lastClaimAt: taskClaimLastAt,
        claimableCount: 0,
        pendingCount: 0,
        completedCount: 0,
        totalCount: 3,
      };
    }
  },

  /**
   * 获取成长任务状态（仿 App 返回格式）
   */
  getGrowthTaskStateLikeApp: async () => {
    try {
      const reply = await getTaskInfo();
      const taskInfo = (reply && reply.task_info) ? reply.task_info : {};
      const growthTasks = buildGrowthTasks(taskInfo);

      const tasks = growthTasks.map((t) => {
        const progress = Math.max(0, toNum(t && t.progress));
        const total = Math.max(0, toNum(t && t.total_progress));
        const isClaimed = !!(t && t.is_claimed);
        const isUnlocked = !!(t && t.is_unlocked);
        const isCompleted = total > 0 && progress >= total;

        return {
          id: toNum(t && t.id),
          desc: (t && t.desc) || `成长任务#${toNum(t && t.id)}`,
          progress,
          totalProgress: total,
          isClaimed,
          isUnlocked,
          isCompleted,
        };
      });

      const totalCount = tasks.length;
      const completedCount = tasks.filter((t) => t.isCompleted).length;

      return {
        key: 'growth_task',
        doneToday: totalCount > 0 && completedCount >= totalCount,
        completedCount,
        totalCount,
        tasks,
      };
    } catch {
      return {
        key: 'growth_task',
        doneToday: false,
        completedCount: 0,
        totalCount: 0,
        tasks: [],
      };
    }
  },
};

async function onTaskClaimTimer() {
  const pause = getPauseRemainMs();
  if (pause > 0) {
    taskScheduler.setTimeoutTask('task_claim_debounce', Math.max(5000, pause), onTaskClaimTimer);
    return;
  }
  const payload = pendingTaskClaim; pendingTaskClaim = null;
  if (!payload) return;
  if (payload.hasClaimable) await claimTasksFromList(payload.claimable);
  await checkAndClaimActives(payload.actives);
  // 图鉴奖励由红点推送触发（onIllustratedRedDot），此处只做兜底轮询：
  // checkAndClaimIllustratedRewards 内部会判断兜底间隔是否到期，未到期直接返回，
  // 不会白发请求。保留这一步是为了红点推送丢失时仍能领到。
  await checkAndClaimIllustratedRewards('poll');
}
function bindTaskSessionState() {
  if (taskSystemInitialized) networkEvents.on('taskInfoNotify', onTaskInfoNotify);
  // 图鉴红点推送：服务端在有可领图鉴奖励时才推。接线后图鉴领奖不再依赖
  // 每轮巡查的轮询，也不再需要为算点券余额读两次背包。
  networkEvents.on('illustratedRewardRedDot', onIllustratedRedDot);
  taskScheduler.bindTimeoutTask('ranch_task_refresh', refreshTaskAfterRanch);
  taskScheduler.bindTimeoutTask('task_claim_debounce', onTaskClaimTimer);
  taskScheduler.bindTimeoutTask('task_init_bootstrap', checkAndClaimTasks);
}

// Persistent-session data capsule. No handles, functions or in-flight work.
if (globalThis.process?.env?.FARM_SESSION_BUSINESS === '1') {
  const { registerDataState } = require('./business-state');
  registerDataState('services/task.js', () => ({ checking, books, taskClaimDoneDateKey, taskClaimLastAt, pendingTaskClaim, taskSystemInitialized }), value => {
      checking = value.checking;
      books = value.books || {};
      taskClaimDoneDateKey = value.taskClaimDoneDateKey;
      taskClaimLastAt = value.taskClaimLastAt;
      pendingTaskClaim = value.pendingTaskClaim;
      taskSystemInitialized = value.taskSystemInitialized;
  }, { idle: () => !checking && !books.checking, bind: bindTaskSessionState, });
}
