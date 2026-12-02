/**
 * 大资产库分页回归探针（批次M）
 *
 * 为什么用桩数据而不是真账号：本地库是生产的逐字节镜像，资产条数造不出
 * "超过一页"的场景；而且这次要验的本质是**前端发出的请求参数**
 * （改造前写死 limit=200 且完全丢弃后端返回的 total），桩能精确断言它。
 *
 * 两个已知的坑，这里都做了处理：
 *   1. addInitScript 每次导航都会重跑，所以换主题必须开新 context，
 *      用 evaluate + reload 是测不准的（会立刻被写回原主题）。
 *   2. 路由是 /global-assets（App.tsx:133），不是 /drama/global-assets。
 *
 * 用法：
 *   $env:PW="D:/AI-Anime/frontend/node_modules/playwright-core"
 *   node tools/global-assets-page-probe.cjs
 * 退出码 0 = 全部通过。
 */
const PW = process.env.PW || 'D:/AI-Anime/frontend/node_modules/playwright-core';
const EXE = process.env.EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PAGE_URL = 'http://localhost:5173/global-assets';
const pw = require(PW);

const PAGE_SIZE = 60;
const TYPES = [['character', 40], ['prop', 20], ['scene', 30], ['video', 20], ['audio', 20]];
function buildAll() {
  const out = [];
  let id = 1;
  for (const [type, n] of TYPES) {
    for (let i = 0; i < n; i++) {
      out.push({
        id, type, name: `${type}-${i + 1}`,
        description: '探针资产', prompt: null, prompt_cn: null,
        image_url: '', video_url: '', audio_url: '',
        status: 'completed', candidates: null, tags: null,
        source_type: 'manual', source_project_id: null,
        usage_count: 0, created_at: '2026-12-02T10:00:00.000Z', updated_at: '2026-12-02T10:00:00.000Z',
      });
      id++;
    }
  }
  return out;
}
const ALL = buildAll();

// 已知的、本次范围外的 antd 弃用告警（AppShell 的 Drawer width、Modal destroyOnClose、
// 静态 Modal.confirm 不吃主题上下文）。它们由用户拍板后单独处理，不该让本探针红着。
const KNOWN_WARNINGS = [
  '`width` is deprecated',
  '`destroyOnClose` is deprecated',
  'Static function can not consume context',
];

const results = [];
const ok = (name, cond, detail) => results.push({ name, pass: !!cond, detail: detail === undefined ? '' : String(detail) });

// stub.totalOverride 用于模拟"删除后总量骤降"，触发页码钳制
function makeStub() { return { totalOverride: null }; }

function installMocks(pg, listReqs, stub) {
  // 注册顺序要紧：Playwright 按"后注册优先"匹配，兜底桩要最先注册
  pg.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  pg.route('**/api/global-assets**', async route => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/stats')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        total: stub.totalOverride ?? ALL.length,
        characters: 40, props: 20, scenes: 30, videos: 20, audios: 20,
      }) });
    }
    if (route.request().method() === 'DELETE') {
      stub.totalOverride = 60;   // 模拟级联删除，把总量打到不足 3 页
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    const type = u.searchParams.get('type');
    const keyword = u.searchParams.get('keyword') || '';
    const page = Number(u.searchParams.get('page') || '0');
    const limit = Number(u.searchParams.get('limit') || '0');
    listReqs.push({ page, limit, type, keyword });
    let pool = type && type !== 'all' ? ALL.filter(a => a.type === type) : ALL.slice();
    if (keyword) pool = pool.filter(a => a.name.includes(keyword));
    if (stub.totalOverride !== null) pool = pool.slice(0, stub.totalOverride);
    // 桩必须按筛选后的量返回 total，否则切到 20 条的小类也会显示分页控件
    const effTotal = stub.totalOverride ?? pool.length;
    const start = (page - 1) * limit;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      items: pool.slice(start, start + limit), total: effTotal, page, limit,
    }) });
  });
}

async function open(b, theme) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript(t => {
    localStorage.setItem('token', 'probe-fake-token');   // 只为过客户端 AuthGuard
    localStorage.setItem('user', JSON.stringify({ id: 1, username: '探针用户', role: 'user', credits: 1200 }));
    localStorage.setItem('frontend-theme', t);
    localStorage.setItem('tn_dismissed_1', '1');
  }, theme);
  const pg = await ctx.newPage();
  const listReqs = [];
  const errs = [];
  const stub = makeStub();
  pg.on('pageerror', e => errs.push(String(e).slice(0, 200)));
  pg.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)); });
  installMocks(pg, listReqs, stub);
  await pg.goto(PAGE_URL, { waitUntil: 'load', timeout: 60000 });
  await pg.waitForSelector('.dga-card', { timeout: 30000 });
  await pg.waitForTimeout(1200);
  return { ctx, pg, listReqs, errs, stub };
}

(async () => {
  const b = await pw.chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const D = await open(b, 'dark');
  const { pg, listReqs, stub } = D;

  const cards = async () => (await pg.$$('.dga-card')).length;
  const pagerVisible = async () => { const e = await pg.$('.dga-pager'); return e ? await e.isVisible() : false; };
  const pagerText = async () => { const e = await pg.$('.dga-pager .ant-pagination-total-text'); return e ? (await e.textContent()) || '' : ''; };

  // ---- 核心：请求参数 ----
  const r0 = listReqs[0] || {};
  ok('A1 首个列表请求 limit=60（改造前写死 200）', r0.limit === 60, JSON.stringify(r0));
  ok('A2 首个列表请求 page=1', r0.page === 1, JSON.stringify(r0));
  ok('A3 首屏渲染 60 张卡片', (await cards()) === 60, 'cards=' + await cards());
  ok('A4 分页控件可见', await pagerVisible());
  const pt = await pagerText();
  ok('A5 文案显示真实总量 130 / 3 页', pt.includes('130') && pt.includes('3'), pt);

  // ---- 翻页 ----
  let mark = listReqs.length;
  await pg.click('.dga-pager .ant-pagination-item-2');
  await pg.waitForTimeout(1200);
  const r2 = listReqs.slice(mark).find(x => x.page === 2);
  ok('A6 点第 2 页发出 page=2&limit=60', !!r2 && r2.limit === 60, JSON.stringify(r2 || null));
  ok('A7 第 2 页仍是 60 张', (await cards()) === 60, 'cards=' + await cards());
  await pg.click('.dga-pager .ant-pagination-item-3');
  await pg.waitForTimeout(1200);
  ok('A8 第 3 页渲染 10 张（130-120）', (await cards()) === 10, 'cards=' + await cards());

  // ---- 切分类 / 搜索都要回到第 1 页 ----
  mark = listReqs.length;
  await pg.click('.dga-tab:has-text("视频")');
  await pg.waitForTimeout(1200);
  const rv = listReqs.slice(mark).find(x => x.type === 'video');
  ok('A9 切分类带 type=video 且 page 重置为 1', !!rv && rv.page === 1, JSON.stringify(rv || null));
  ok('A10 视频类 20 条不显示分页控件', !(await pagerVisible()));

  await pg.click('.dga-tab:has-text("全部")');
  await pg.waitForTimeout(1200);
  await pg.click('.dga-pager .ant-pagination-item-2');
  await pg.waitForTimeout(1000);
  mark = listReqs.length;
  await pg.fill('.dga-search input', 'character');
  await pg.waitForTimeout(1500);
  const rs = listReqs.slice(mark).find(x => x.keyword === 'character');
  ok('A11 搜索时 page 重置为 1', !!rs && rs.page === 1, JSON.stringify(rs || null));

  // ---- 页码钳制（分页自己会引入的"空列表假象"）----
  await pg.fill('.dga-search input', '');
  await pg.waitForTimeout(1300);
  await pg.click('.dga-tab:has-text("全部")');
  await pg.waitForTimeout(1300);
  await pg.click('.dga-pager .ant-pagination-item-3');
  await pg.waitForTimeout(1300);
  mark = listReqs.length;
  await pg.click('.dga-card');
  await pg.waitForSelector('.ant-modal', { timeout: 15000 });
  await pg.waitForTimeout(700);

  // 先锁住"普通 Modal 走 ConfigProvider 令牌、暗色正常"这一事实。
  // 将来若有人为修静态 confirm 去动全局弹窗样式，这条会在好的被弄坏时报警。
  const normalBg = await pg.evaluate(() => {
    const el = document.querySelector('.ant-modal-container');
    return el ? getComputedStyle(el).backgroundColor : null;
  });
  ok('A12b 普通 Modal 暗色容器底色 = rgb(30,41,59)（跟随主题，勿改坏）', normalBg === 'rgb(30, 41, 59)', 'bg=' + normalBg);

  // ---- 静态 Modal.confirm 的暗色主题（批次M2 已修，这里做回归门禁）----
  // 根因：antd v6 把 Modal 内容容器从 .ant-modal-content 改名 .ant-modal-container，
  // index.css 那条 [data-theme=dark] .ant-modal-content 因此是死规则；而静态
  // Modal.confirm 不吃 ConfigProvider 令牌（antd 自己会 warn），于是暗色下渲染成
  // 「深色标题栏 + 白底正文」。修法见 index.css:83 起。
  // 关键教训：只把容器改暗会把原本「黑字白底（对比 21）」变成「黑字黑底（对比 1.4）」，
  // 所以必须连 confirm-title / confirm-content 的文字色一起补，这两条不是可选项。
  const del = await pg.$('.ant-modal button:has-text("删除")');
  ok('A12 详情弹窗里有删除按钮', !!del);
  if (del) {
    await del.click();
    await pg.waitForSelector('.ant-modal-confirm', { timeout: 10000 });
    await pg.waitForTimeout(500);
    const cbg = await pg.evaluate(() => {
      const c = document.querySelector('.ant-modal-confirm');
      if (!c) return { err: 'no .ant-modal-confirm' };
      const g = (sel) => { const e = c.querySelector(sel); return e ? getComputedStyle(e) : null; };
      const cont = g('.ant-modal-container');
      const title = g('.ant-modal-confirm-title');
      const content = g('.ant-modal-confirm-content');
      return {
        containerBg: cont ? cont.backgroundColor : null,
        titleColor: title ? title.color : null,
        contentColor: content ? content.color : null,
        theme: document.documentElement.getAttribute('data-theme'),
      };
    });
    ok('A13 暗色静态 confirm 容器底色 = rgb(30,41,59)（不再是白底）', cbg.containerBg === 'rgb(30, 41, 59)', JSON.stringify(cbg));
    ok('A13b 暗色静态 confirm 标题文字已提亮（否则黑字黑底不可读）', cbg.titleColor === 'rgb(241, 245, 249)', 'color=' + cbg.titleColor);
    ok('A13c 暗色静态 confirm 说明文字已提亮', cbg.contentColor === 'rgb(163, 177, 197)', 'color=' + cbg.contentColor);
    const yes = await pg.$('.ant-modal-confirm .ant-btn-dangerous');
    ok('A14 确认框有删除按钮', !!yes);
    if (yes) {
      await yes.click();
      await pg.waitForTimeout(2300);
      const after = listReqs.slice(mark);
      ok('A15 总量骤降到 60 后自动回退到第 1 页（而非空列表假象）', after.some(x => x.page === 1), JSON.stringify(after.map(x => x.page)));
      ok('A16 回退后分页控件隐藏', !(await pagerVisible()));
    }
  }
  const known = D.errs.filter(e => KNOWN_WARNINGS.some(k => e.includes(k)));
  const unknown = D.errs.filter(e => !KNOWN_WARNINGS.some(k => e.includes(k)));
  ok('A17 暗色无未知 JS 错误', unknown.length === 0, unknown.slice(0, 2).join(' | ') + (known.length ? '  (已知告警 ' + known.length + ' 条已忽略)' : ''));
  await D.ctx.close();

  // ---- 浅色：必须开新 context，reload 测不准 ----
  const L = await open(b, 'light');
  ok('B1 浅色主题确实生效', (await L.pg.getAttribute('html', 'data-theme')) === 'light');
  const lb = await L.pg.$('.dga-pager');
  const lbox = lb ? await lb.boundingBox() : null;
  ok('B2 浅色下分页控件有实际尺寸', !!lbox && lbox.height > 10 && lbox.width > 50, JSON.stringify(lbox));
  const lbg = await L.pg.evaluate(() => {
    const el = document.querySelector('.dga-pager .ant-pagination-item-active');
    return el ? getComputedStyle(el).backgroundColor : null;
  });
  ok('B3 浅色下当前页码按钮吃主题色（非暗色残留）', !!lbg && lbg !== 'rgba(0, 0, 0, 0)', 'bg=' + lbg);
  const lUnknown = L.errs.filter(e => !KNOWN_WARNINGS.some(k => e.includes(k)));
  ok('B4 浅色无未知 JS 错误', lUnknown.length === 0, lUnknown.slice(0, 2).join(' | '));
  await L.ctx.close();

  const failed = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? '  PASS  ' : '  FAIL  ') + r.name + (r.detail ? '   [' + r.detail + ']' : '')));
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  await b.close();
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('探针失败: ' + (e && e.stack || e)); process.exit(2); });
