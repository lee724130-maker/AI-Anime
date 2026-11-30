#!/usr/bin/env node
/* =============================================================================
   Agnes 生图多线路纯函数自检（无网络、无数据库、无计费）
   背景：2026-11-25 的多线路改造当时写了 38 项断言，但那份脚本放在 Temp 里、
   从未进仓库 —— 等于这段分配逻辑一直没有回归保护。本文件把它补上并纳入版本控制。

   运行：node tools/agnes-lanes-check.cjs     （退出码 0 = 全通过）
   依赖：backend/dist 已编译（npx tsc 后产物）
   ============================================================================= */
const path = require('path');
const fs = require('fs');

const distEntry = path.resolve(__dirname, '../backend/dist/src/utils/agnes-image-lanes.js');
if (!fs.existsSync(distEntry)) {
  console.error('❌ 找不到编译产物 ' + distEntry + '\n   请先在 backend 目录执行 npx tsc');
  process.exit(2);
}
const { resolveAgnesImageLanes, pickAgnesImageLane, agnesLaneAttemptOrder, AGNES_IMAGE_ENDPOINT_CN } = require(distEntry);

let pass = 0, fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
};
const CN = 'sk-cn-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const INTL = 'sk-intl-key-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const INTL_EP = 'https://apihub.agnes-ai.com/v1/images/generations';

console.log('===== 1. resolveAgnesImageLanes：第二条线路的启用条件 =====');
{
  let l = resolveAgnesImageLanes(CN);
  ok(l.length === 1 && l[0].id === 'cn', '无 intl 配置 → 只有 CN 一条（与改造前行为一致）', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL);
  ok(l.length === 1, '只有 key 没有 endpoint → 仍单线路（绝不猜路径）', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, null, INTL_EP);
  ok(l.length === 1, '只有 endpoint 没有 key → 仍单线路', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL, INTL_EP);
  ok(l.length === 2 && l[0].id === 'cn' && l[1].id === 'intl', 'key+endpoint 齐备 → 双线路，CN 仍是首位', l.map(x => x.id));
  ok(l[1].endpoint === INTL_EP, 'intl 线路用的是配置里的 endpoint，未被硬编码覆盖', l[1].endpoint);
  ok(l[0].apiKey === CN && l[1].apiKey === INTL, '两线路各用自己的 key，不串号', [l[0].apiKey.slice(0, 8), l[1].apiKey.slice(0, 8)]);

  l = resolveAgnesImageLanes(CN, INTL, AGNES_IMAGE_ENDPOINT_CN);
  ok(l.length === 1, 'endpoint 与 CN 相同 → 视为同账号，不开第二条（防把同账号拆两条链打出 429）', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, CN, INTL_EP);
  ok(l.length === 1, '两把 key 相同 → 视为同账号，不开第二条', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL, INTL_EP + '/');
  ok(l.length === 2, 'endpoint 带尾斜杠仍识别为有效（不被误判成不同/无效）', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL, 'http://apihub.agnes-ai.com/v1/images/generations');
  ok(l.length === 1, '非 https → 拒绝开第二条线路', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL, 'https://apihub.agnes-ai.com/v1');
  ok(l.length === 1, '只给 host 不给 generations 路径 → 拒绝（不猜路径）', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, INTL, 'https://apihub.agnes-ai.com/v1/images/generations/');
  ok(l.length === 2, 'generations 带尾斜杠可接受', l.map(x => x.id));

  l = resolveAgnesImageLanes(CN, '   ', INTL_EP);
  ok(l.length === 1, 'intl key 为空白串 → 视为未配置', l.map(x => x.id));

  l = resolveAgnesImageLanes('  ' + CN + '  ', INTL, INTL_EP);
  ok(l.length === 2, 'CN key 带首尾空格不影响同 key 判定', l.map(x => x.id));
}

console.log('\n===== 2. pickAgnesImageLane：负载选择与平票轮转 =====');
{
  const lanes = [{ id: 'cn' }, { id: 'intl' }];
  const noCooldown = () => false;

  ok(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, noCooldown, 0).id === 'cn', '平票 seq=0 → cn');
  ok(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, noCooldown, 1).id === 'intl', '平票 seq=1 → intl（本轮修复的核心：旧实现这里恒为 cn）');
  ok(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, noCooldown, 2).id === 'cn', '平票 seq=2 → 回到 cn（轮转成立）');
  ok(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, noCooldown, 3).id === 'intl', '平票 seq=3 → intl');

  ok(pickAgnesImageLane(lanes, { cn: 5, intl: 1 }, noCooldown, 0).id === 'intl', 'intl 更闲 → 选 intl（即使 seq 为偶数）');
  ok(pickAgnesImageLane(lanes, { cn: 1, intl: 5 }, noCooldown, 1).id === 'cn', 'cn 更闲 → 选 cn（负载优先于轮转）');
  ok(pickAgnesImageLane(lanes, {}, noCooldown, 0).id === 'cn', 'pending 为空对象 → 都算 0，按平票轮转');

  ok(pickAgnesImageLane(lanes, { cn: 9, intl: 0 }, (id) => id === 'intl', 0).id === 'cn', 'intl 在冷却 → 即使它更闲也不选');
  ok(pickAgnesImageLane(lanes, { cn: 0, intl: 0 }, () => true, 0) === null, '全部冷却 → 返回 null（由调用方决定兜底）');
  ok(pickAgnesImageLane([], {}, noCooldown, 0) === null, '空线路表 → null，不抛异常');

  // 单线路时必须永远返回 cn（未配第二把 key 的行为要与改造前完全一致）
  let allCn = true;
  for (let s = 0; s < 10; s++) if (pickAgnesImageLane([{ id: 'cn' }], { cn: s }, noCooldown, s).id !== 'cn') allCn = false;
  ok(allCn, '单线路场景 seq 任意 → 永远 cn（无回退风险）');

  // 三线路平票应均匀轮转
  const three = [{ id: 'cn' }, { id: 'intl' }, { id: 'x' }];
  const got = [0, 1, 2, 3, 4, 5].map(s => pickAgnesImageLane(three, { cn: 0, intl: 0, x: 0 }, noCooldown, s).id);
  ok(got.join(',') === 'cn,intl,x,cn,intl,x', '三线路平票均匀轮转', got.join(','));
}

console.log('\n===== 3. agnesLaneAttemptOrder：失败转移候选顺序 =====');
{
  const lanes = [{ id: 'cn' }, { id: 'intl' }];
  const o1 = agnesLaneAttemptOrder(lanes, lanes[1]);
  ok(o1.map(x => x.id).join(',') === 'intl,cn', '选中 intl 时把 intl 放首位、cn 作为后备', o1.map(x => x.id));
  const o2 = agnesLaneAttemptOrder(lanes, lanes[0]);
  ok(o2.map(x => x.id).join(',') === 'cn,intl', '选中 cn 时顺序不变（默认行为与改造前一致）', o2.map(x => x.id));
  const o3 = agnesLaneAttemptOrder(lanes, null);
  ok(o3.length === 2 && o3.map(x => x.id).join(',') === 'cn,intl', 'pick 返回 null（全冷却）→ 仍按原顺序各试一次，不直接失败', o3.map(x => x.id));
  ok(agnesLaneAttemptOrder([{ id: 'cn' }], null).length === 1, '单线路全冷却 → 候选仍是 1 条');
}

console.log('\n===== 4. 端点常量未被改动（防误改导致全站生图换域名）=====');
{
  ok(AGNES_IMAGE_ENDPOINT_CN === 'https://api.agnes-ai.cn/v1/images/generations',
    'CN 端点常量仍是 api.agnes-ai.cn（2026-11-05 实测可用；改成 .com 会 401 Invalid token）', AGNES_IMAGE_ENDPOINT_CN);
}

console.log(`\n---- 汇总 ---- 通过=${pass} 失败=${fail}`);
process.exit(fail ? 1 : 0);
