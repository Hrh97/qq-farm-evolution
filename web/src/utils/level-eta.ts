// 升级时间估算：在途作物经验 + 下一茬预测。
// 纯函数，方便单测。口径见 estimateLevelEta 注释。

export interface LevelEtaInput {
  /** 距下一级还差的经验 */
  expNeeded: number
  /** 本次运行历史经验速率（经验/小时），0 表示没有 */
  ratePerHour: number
  /** 已种未收的在途经验 */
  pendingExp: number
  /** 最近一批在途作物成熟还要多少秒 */
  pendingNextMatureInSec: number
  /** 可种地块数（空地 + 在途地，即轮作规模） */
  landCount: number
  /** 当前策略下下一茬种子的单次收获经验 */
  nextSeedExp: number
  /** 下一茬种子的生长时长（秒） */
  nextSeedGrowSec: number
}

export interface LevelEtaResult {
  /** 预计升级还要多少分钟；null 表示算不出 */
  minutes: number | null
  /** 口径标签 */
  label: string
  /** 悬浮提示 */
  title: string
  /** 在途经验覆盖不了时，预测了多少茬 */
  cycles: number
}

const MAX_CYCLES = 48

function formatMinutes(minutes: number): string {
  if (minutes < 60)
    return `约 ${Math.ceil(minutes)} 分钟后升级`
  return `约 ${(minutes / 60).toFixed(1)} 小时后升级`
}

/**
 * 估算距升级的时间。
 *
 * 优先用在途经验：够升级就报最近一批成熟时刻；不够则按当前种植策略预测
 * 下一茬（经验/小时最高且等级够的种子），逐茬累加直到覆盖缺口。预测也
 * 覆盖不了（没有排行数据）才回退历史速率，最后才是「只报在途到账」。
 */
export function estimateLevelEta(input: LevelEtaInput): LevelEtaResult {
  const expNeeded = Math.max(0, input.expNeeded)
  const pendingExp = Math.max(0, input.pendingExp)
  const minutesToNext = Math.max(0, input.pendingNextMatureInSec) / 60
  const landCount = Math.max(0, Math.floor(input.landCount))
  const nextSeedExp = Math.max(0, input.nextSeedExp)
  const nextSeedGrowMin = Math.max(0, input.nextSeedGrowSec) / 60
  const ratePerHour = Math.max(0, input.ratePerHour)

  if (expNeeded <= 0)
    return { minutes: null, label: '', title: '', cycles: 0 }

  if (pendingExp > 0 && pendingExp >= expNeeded) {
    return {
      minutes: minutesToNext,
      label: '含在途估算',
      title: `在途 ${pendingExp} 经验已覆盖升级所需 ${expNeeded}，按最近一批成熟时刻估算`,
      cycles: 0,
    }
  }

  // 在途不够：按策略预测下一茬，逐茬累加
  const perCycleExp = landCount * nextSeedExp
  if (perCycleExp > 0 && nextSeedGrowMin > 0) {
    const remain = expNeeded - pendingExp
    const cycles = Math.min(MAX_CYCLES, Math.ceil(remain / perCycleExp))
    const minutes = minutesToNext + cycles * nextSeedGrowMin
    const covered = pendingExp + cycles * perCycleExp >= expNeeded
    return {
      minutes,
      label: '含下一茬预测',
      title: covered
        ? `在途 ${pendingExp} 经验，之后按当前策略预测再种 ${cycles} 茬（每茬 ${perCycleExp} 经验、${Math.round(nextSeedGrowMin)} 分钟）可升级。实际受商店限购、任务优先选种、被偷影响`
        : `预测 ${cycles} 茬仍未覆盖升级所需，显示的是预测上限`,
      cycles,
    }
  }

  if (pendingExp > 0 && ratePerHour > 0) {
    return {
      minutes: minutesToNext + (expNeeded - pendingExp) / (ratePerHour / 60),
      label: '含在途估算',
      title: `在途 ${pendingExp} 经验，剩余按本次运行历史速率 ${Math.floor(ratePerHour)}/小时 估算`,
      cycles: 0,
    }
  }

  if (pendingExp > 0) {
    return {
      minutes: null,
      label: '含在途估算',
      title: `在途 ${pendingExp} 经验约 ${Math.ceil(minutesToNext)} 分钟后到账，但还差 ${expNeeded - pendingExp}，暂无历史速率可外推`,
      cycles: 0,
    }
  }

  if (ratePerHour > 0) {
    return {
      minutes: expNeeded / (ratePerHour / 60),
      label: '历史效率估算',
      title: '按本次运行已获得经验的平均速度估算，未计入尚未收获作物的经验；集中成熟时可能有较大偏差。',
      cycles: 0,
    }
  }

  return { minutes: null, label: '', title: '', cycles: 0 }
}

export function formatLevelEta(minutes: number | null, fallback: string): string {
  if (minutes === null || !Number.isFinite(minutes) || minutes < 0)
    return fallback
  return formatMinutes(minutes)
}
