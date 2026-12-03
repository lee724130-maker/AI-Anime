/**
 * 充值页文案回归（批次O）
 *
 * 改的动机：原文「建议等正式版上线后再充值」直接印在用户正要掏钱的页面上，
 * 是最硬的劝退。但前半句「暂无额外算力加成」经核实是事实，不能整段删——
 * 删掉就变成隐瞒。所以这次是「去掉劝退、保留事实」。
 *
 * 保留的事实必须可验证，探针要断言新文案里没有新的假话：
 *   - 全站没有任何按积分/付费切模型的逻辑（grep credits>= / isVip / premium 零命中）
 *   - 但视频生成会按 video_provider=auto 在 Agnes / 通义 / 火山之间路由
 *     （ai-service.util.ts:1086、1100-1109、1396），
 *     所以「统一使用某模型」这类说法是假的，绝不能写进文案。
 *
 * 用法：
 *   $env:PW="D:/AI-Anime/frontend/node_modules/playwright-core"
 *   node tools/order-copy-probe.cjs
 */
const PW = process.env.PW || 'D:/AI-Anime/frontend/node_modules/playwright-core';
const EXE = process.env.EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pw = require(PW);
const BASE = process.env.BASE || 'http://localhost:5173';

const PLANS = [
  { key: 'starter', name: '体验版', amount: 19.9, credits: 200, badge: '适合试用' },
  { key: 'creator', name: '创作者版', amount: 59.9, credits: 700, badge: '推荐' },
  { key: 'studio', name: '工作室版', amount: 199.0, credits: 2500, badge: '批量生产' },
];

// 旧文案里必须彻底消失的短语
const BANNED = ['建议等正式版上线后再充值', '当前为测试阶段', '视频生成使用免费模型', '暂无额外算力加成', '支付功能暂时未开通'];
// 新文案必须出现、且我已逐条验证为真的表述
const REQUIRED = ['只增加可用积分', '不设算力档位差异', '自动调度', '自动尝试备用模型'];

const results = [];
const ok = (n, c, d) => results.push({ n, pass: !!c, d: d === undefined ? '' : String(d) });

async function open(b, theme) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript((t) => {
    localStorage.setItem('token', 'probe-fake-token');
    localStorage.setItem('user', JSON.stringify({ id: 901, username: '探针用户', role: 'user', credits: 120 }));
    localStorage.setItem('frontend-theme', t);
    localStorage.setItem('tn_dismissed_901', '1');   // 关掉新用户说明弹窗，别和充值页叠在一起
  }, theme);
  const pg = await ctx.newPage();
  const errs = [];
  pg.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  pg.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)); });
  pg.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  pg.route('**/api/user/profile', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ id: 901, username: '探针用户', credits: 120, test_notice_dismissed: true }),
  }));
  pg.route('**/api/admin/site/config', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ site_name: 'AI 动漫短剧', site_notice: '', recharge_enabled: '1' }),
  }));
  pg.route('**/api/order/plans', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PLANS) }));
  pg.route('**/api/order/list', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"items":[]}' }));
  await pg.goto(BASE + '/order', { waitUntil: 'load', timeout: 60000 });
  await pg.waitForTimeout(2500);
  return { ctx, pg, errs };
}

(async () => {
  const b = await pw.chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const D = await open(b, 'dark');
  const { pg } = D;

  ok('A1 主题确实是 dark', (await pg.getAttribute('html', 'data-theme')) === 'dark');

  const alert = await pg.evaluate(() => {
    const el = document.querySelector('.ord-notice .ant-alert, .ant-alert');
    if (!el) return null;
    const msg = el.querySelector('.ant-alert-message');
    return {
      text: ((msg || el).textContent || '').trim(),
      cls: (el.className || '').toString(),
      hasClose: !!el.querySelector('.ant-alert-close-icon'),
    };
  });
  ok('A2 提示条存在且有文本', !!alert && alert.text.length > 10, alert && alert.text.slice(0, 60));

  for (const p of BANNED) ok(`A3 已移除劝退/失实短语：${p}`, !!alert && !alert.text.includes(p));
  for (const p of REQUIRED) ok(`A4 新文案保留事实表述：${p}`, !!alert && alert.text.includes(p));

  ok('A5 提示条不再是 warning（黄色警告框本身就在暗示有问题）', !!alert && /ant-alert-info/.test(alert.cls) && !/ant-alert-warning/.test(alert.cls), alert && alert.cls.slice(0, 80));
  ok('A6 仍可关闭（没有强塞给用户）', !!alert && alert.hasClose);

  // 页面整体不应再出现任何被禁短语
  const body = await pg.evaluate(() => document.body.innerText || '');
  const leaked = BANNED.filter((p) => body.includes(p));
  ok('A7 整页正文都不含被禁短语', leaked.length === 0, leaked.join(' / ') || '(无)');

  // 充值确实可用：三档价格都在，且没有被 gate 掉
  ok('A8 三档套餐价格都渲染出来了', /19\.9/.test(body) && /59\.9/.test(body) && /199/.test(body));
  const buyBtns = await pg.$$('.ord-plan__buy, .ord-plan button');
  ok('A9 套餐上有可点的购买按钮', buyBtns.length >= 3, 'buttons=' + buyBtns.length);
  ok('A10 页面没有「暂未开放」类阻断提示', !/暂未开放|未开通/.test(body));

  // 关闭交互
  if (alert && alert.hasClose) {
    await pg.click('.ant-alert .ant-alert-close-icon, .ant-alert-close-icon');
    await pg.waitForTimeout(700);
    const gone = await pg.evaluate(() => !document.querySelector('.ord-notice .ant-alert'));
    ok('A11 点关闭后提示条消失', gone);
  }

  const known = D.errs.filter((e) => /deprecated|Static function can not consume/.test(e));
  const unknown = D.errs.filter((e) => !/deprecated|Static function can not consume/.test(e));
  ok('A12 无未知 JS 错误', unknown.length === 0, unknown.slice(0, 2).join(' | ') + (known.length ? `  (已知告警 ${known.length} 条已忽略)` : ''));
  await D.ctx.close();

  // 浅色
  const L = await open(b, 'light');
  ok('B1 浅色主题生效', (await L.pg.getAttribute('html', 'data-theme')) === 'light');
  const lb = await L.pg.evaluate(() => document.body.innerText || '');
  const lLeaked = BANNED.filter((p) => lb.includes(p));
  ok('B2 浅色下同样无被禁短语', lLeaked.length === 0, lLeaked.join(' / ') || '(无)');
  // ⚠️ antd v6 的 Alert 已经把 message 直接渲染进 .ant-alert 本体，
  //    不再有 .ant-alert-message 子元素（v5 有）。按旧选择器取会拿到 null，
  //    造成「颜色不可读」的假失败。这里读本体。
  const lAlert = await L.pg.evaluate(() => {
    const el = document.querySelector('.ord-notice .ant-alert') || document.querySelector('.ant-alert');
    return el ? getComputedStyle(el).color : null;
  });
  ok('B3 浅色下提示文字颜色可读（非白底白字）', !!lAlert && lAlert !== 'rgb(255, 255, 255)', 'color=' + lAlert);
  const lUnknown = L.errs.filter((e) => !/deprecated|Static function can not consume/.test(e));
  ok('B4 浅色无未知 JS 错误', lUnknown.length === 0, lUnknown.slice(0, 2).join(' | '));
  await L.ctx.close();

  const failed = results.filter((r) => !r.pass);
  results.forEach((r) => console.log((r.pass ? '  PASS  ' : '  FAIL  ') + r.n + (r.d ? '  [' + r.d + ']' : '')));
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  await b.close();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('探针失败: ' + (e && e.stack || e)); process.exit(2); });
