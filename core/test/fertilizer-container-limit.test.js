// 回归：化肥容器上限必须按官方目录 max_count 实算，不能硬编码 990 小时。
// 背景：容器 1011/1012 的 max_count = 3599999 秒 = 999.9997 小时。
// 旧实现硬编码 990h，容器接近满时会少算约 10 小时余量，
// 把明明装得下的化肥道具（1h/4h/12h）全部跳过（floor(剩余/单件时长)=0）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const warehouseSrc = fs.readFileSync(path.join(__dirname, '../src/services/warehouse.js'), 'utf8');
const gameConfig = require('../src/config/gameConfig');

test('容器上限从物品目录 max_count 实算（不再硬编码 990）', () => {
  const normal = gameConfig.getItemById(1011);
  const organic = gameConfig.getItemById(1012);
  assert.ok(normal && organic, '目录应有普通/有机容器');
  assert.equal(normal.max_count, 3599999);
  assert.equal(organic.max_count, 3599999);
  // 旧硬编码 990 会比真实上限少约 10 小时
  assert.ok(normal.max_count / 3600 > 999, '真实上限应 >999h');
});

test('源码不再使用硬编码 990 作为容器上限判定', () => {
  assert.match(
    warehouseSrc,
    /getFertilizerContainerLimitHours/,
    '应有按目录实算上限的函数',
  );
  assert.doesNotMatch(
    warehouseSrc,
    /current >= FERTILIZER_CONTAINER_LIMIT_HOURS\b/,
    '不应直接用硬编码常量比较',
  );
  assert.doesNotMatch(
    warehouseSrc,
    /FERTILIZER_CONTAINER_LIMIT_HOURS - current/,
    '不应直接用硬编码常量算余量',
  );
});

test('临界场景：容器 989.4h + 7 个 1 小时化肥，按真实上限应全部可用', () => {
  // 复刻旧逻辑：990h 上限 → floor((990-989.4)/1)=0 → 全部跳过
  const containerSeconds = 3561837;
  const currentHours = containerSeconds / 3600; // 989.40h
  const limitHours = 3599999 / 3600; // 999.9997h

  const oldMaxByHours = Math.floor((990 - currentHours) / 1);
  assert.equal(oldMaxByHours, 0, '旧 990h 上限算出 0 个 → 全部跳过');

  const newMaxByHours = Math.floor((limitHours - currentHours) / 1);
  assert.ok(newMaxByHours >= 7, `真实上限应能装下 7 个 1 小时化肥（算出 ${newMaxByHours}）`);

  // 4 小时化肥同理：旧逻辑算出 0，新逻辑至少 2 个
  assert.equal(Math.floor((990 - currentHours) / 4), 0);
  assert.ok(Math.floor((limitHours - currentHours) / 4) >= 2);
});

test('回退值保守：目录读不到 max_count 时仍用 990h（宁可不塞也不溢出）', () => {
  assert.match(warehouseSrc, /FERTILIZER_CONTAINER_LIMIT_HOURS_FALLBACK = 990/);
});
