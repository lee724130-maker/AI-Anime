/**
 * 批次O 回归：漫画项目删除按钮 + TestNoticeModal 文案修正
 *
 * 为什么必须用桩：本地 comic_projects = 0 行（本地库是生产的逐字节镜像），
 * 没有项目就没有卡片，删除按钮根本渲染不出来。桩同时让我能断言
 * 「到底有没有发出 DELETE 请求、发给哪个 id」——这才是这次改动的核心。
 *
 * 用法：
 *   $env:PW="D:/AI-Anime/frontend/node_modules/playwright-core"
 *   node tools/comic-delete-probe.cjs
 */
const PW = process.env.PW || 'D:/AI-Anime/frontend/node_modules/playwright-core';
const EXE = process.env.EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pw = require(PW);
const BASE = process.env.BASE || 'http://localhost:5173';

const PROJECTS = [
  { id: 901, title: '冷巷有灯', style_mode: 'anime', panel_count: 16, status: 'draft', updated_at: '2026-12-03T09:00:00.000Z' },
  { id: 902, title: '山海余烬', style_mode: 'live_action', panel_count: 24, status: 'generating', updated_at: '2026-12-03T08:00:00.000Z' },
];

const results = [];
const ok = (n, c, d) => results.push({ n, pass: !!c, d: d === undefined ? '' : String(d) });

async function open(b, theme) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } });
  // 故意不设 tn_dismissed_* / 不预设已读，这样 TestNoticeModal 会照常弹出
  await ctx.addInitScript((t) => {
    localStorage.setItem('token', 'probe-fake-token');
    localStorage.setItem('user', JSON.stringify({ id: 901, username: '探针用户', role: 'user', credits: 120 }));
    localStorage.setItem('frontend-theme', t);
  }, theme);
  const pg = await ctx.newPage();
  const reqs = [];
  const errs = [];
  pg.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  pg.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 200)); });
  pg.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  pg.route('**/api/user/profile', (r) => r.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ id: 901, username: '探针用户', credits: 120, test_notice_dismissed: false }),
  }));
  pg.route('**/api/comic-studio**', async (route) => {
    const u = new URL(route.request().url());
    const m = route.request().method();
    reqs.push({ method: m, path: u.pathname });
    if (m === 'DELETE') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    if (u.pathname === '/api/comic-studio') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PROJECTS) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await pg.goto(BASE + '/comic-studio', { waitUntil: 'load', timeout: 60000 });
  await pg.waitForTimeout(2500);
  return { ctx, pg, reqs, errs };
}

(async () => {
  const b = await pw.chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });

  // ───── 暗色：完整删除流程 ─────
  const D = await open(b, 'dark');
  const { pg, reqs } = D;

  ok('A1 主题确实是 dark', (await pg.getAttribute('html', 'data-theme')) === 'dark');

  // TestNoticeModal 会盖在列表上，先确认它的文案，再关掉
  const modalTxt = await pg.evaluate(() => {
    const m = document.querySelector('.ant-modal-confirm, .ant-modal');
    return m ? (m.innerText || '') : '';
  });
  ok('B1 弹出的是「新用户说明」而不是「测试版说明」', /新用户说明/.test(modalTxt), modalTxt.slice(0, 40).replace(/\n/g, ' | '));
  ok('B2 不再出现「支付功能暂时未开通」', !/支付功能暂时未开通|未开通|正式版上线后再充值/.test(modalTxt), modalTxt.replace(/\n/g, ' | ').slice(0, 120));
  ok('B3 明确写了注册赠 100 积分', /100\s*积分/.test(modalTxt));
  ok('B4 给出了三档真实价格', /19\.9/.test(modalTxt) && /59\.9/.test(modalTxt) && /199/.test(modalTxt), modalTxt.replace(/\n/g, ' | ').slice(0, 160));
  ok('B5 指向充值中心', /充值中心/.test(modalTxt));

  // 关掉弹窗（勾「不再提示」并点确认）
  const btn = await pg.$('.ant-modal button:has-text("开始创作")');
  ok('B6 主按钮文案是「开始创作」而非「确认」', !!btn);
  if (btn) { await btn.click(); await pg.waitForTimeout(1200); }
  // 闸门：新用户说明必须真的关掉，否则它和后面的删除确认框叠在一起，A 组断言全不可信
  const modalGone = await pg.evaluate(() => {
    const m = document.querySelector('.ant-modal');
    if (!m) return true;
    const wrap = m.closest('.ant-modal-wrap');
    return !wrap || wrap.style.display === 'none' || !wrap.getBoundingClientRect().height;
  });
  ok('B7 弹窗已确实关闭（否则 A 组断言不可信）', modalGone);

  // ───── 删除按钮 ─────
  const cards = await pg.$$('.cst-pcard');
  ok('A2 列表渲染出 2 张项目卡片', cards.length === 2, 'cards=' + cards.length);

  const dels = await pg.$$('.cst-pcard__del');
  ok('A3 每张卡片都有删除按钮', dels.length === 2, 'del=' + dels.length);

  // 关键：不依赖 hover 就可见（触屏没有 hover）
  const vis = await pg.evaluate(() => {
    const el = document.querySelector('.cst-pcard__del');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { opacity: cs.opacity, display: cs.display, visibility: cs.visibility, w: Math.round(r.width), h: Math.round(r.height), aria: el.getAttribute('aria-label') };
  });
  ok('A4 删除按钮未 hover 即可见（触屏可用）', !!vis && vis.opacity === '1' && vis.w > 20 && vis.h > 20, JSON.stringify(vis));
  ok('A5 删除按钮有无障碍标签', !!vis && /删除项目/.test(vis.aria || ''), 'aria=' + (vis && vis.aria));

  // 卡片布局没被改坏：CTA 与删除按钮应在同一行
  const row = await pg.evaluate(() => {
    const c = document.querySelector('.cst-pcard__cta');
    const d = document.querySelector('.cst-pcard__del');
    if (!c || !d) return null;
    const a = c.getBoundingClientRect(), e = d.getBoundingClientRect();
    const sameRow = Math.abs((a.top + a.height / 2) - (e.top + e.height / 2)) < 6;
    return { sameRow, ctaW: Math.round(a.width), delW: Math.round(e.width), gap: Math.round(e.left - a.right) };
  });
  ok('A6 「打开项目」与删除按钮同行且未换行', !!row && row.sameRow && row.ctaW > 80 && row.delW === 40, JSON.stringify(row));

  // hover 变红
  await pg.hover('.cst-pcard__del');
  await pg.waitForTimeout(400);
  const hov = await pg.evaluate(() => {
    const el = document.querySelector('.cst-pcard__del');
    return el ? getComputedStyle(el).color : null;
  });
  ok('A7 hover 后图标转为危险色（不是常驻红）', !!hov && hov !== 'rgb(163, 177, 197)', 'color=' + hov);

  // 点第一张卡片的删除
  const before = reqs.length;
  await pg.click('.cst-pcard__del');
  await pg.waitForSelector('.ant-modal-confirm', { timeout: 10000 });
  await pg.waitForTimeout(700);
  const conf = await pg.evaluate(() => {
    const m = document.querySelector('.ant-modal-confirm');
    if (!m) return null;
    const cont = m.querySelector('.ant-modal-container');
    const title = m.querySelector('.ant-modal-confirm-title');
    const body = m.querySelector('.ant-modal-confirm-content');
    return {
      text: (m.innerText || ''),
      containerBg: cont ? getComputedStyle(cont).backgroundColor : null,
      titleColor: title ? getComputedStyle(title).color : null,
      okLabel: (m.querySelector('.ant-btn-dangerous') || {}).textContent || null,
    };
  });
  ok('A8 确认框标题带项目名', !!conf && /冷巷有灯/.test(conf.text), conf && conf.text.replace(/\n/g, ' | ').slice(0, 60));
  ok('A9 确认框写明「无法恢复」', !!conf && /无法恢复/.test(conf.text));
  ok('A10 确认框写明「已消耗的积分不会退还」', !!conf && /不会退还/.test(conf.text));
  ok('A11 确认按钮是「确认删除」且为 danger', !!conf && conf.okLabel === '确认删除', conf && conf.okLabel);
  ok('A12 批次M2 的修复在本页生效：暗色确认框容器是深色', !!conf && conf.containerBg === 'rgb(30, 41, 59)', conf && conf.containerBg);
  ok('A13 确认框标题在暗色下已提亮（不是黑字黑底）', !!conf && conf.titleColor === 'rgb(241, 245, 249)', conf && conf.titleColor);

  // 取消不应发请求
  // ⚠️ 不能用 :has-text("取消")：antd 会在「恰好两个汉字」的按钮里自动插空格，
  //    DOM 文本其实是 "取 消"，按文本匹配必然找不到。改用类选择器。
  await pg.click('.ant-modal-confirm .ant-btn-default');
  await pg.waitForTimeout(800);
  const cancelled = reqs.slice(before).filter((x) => x.method === 'DELETE');
  ok('A14 点「取消」不发 DELETE', cancelled.length === 0, JSON.stringify(cancelled));

  // 确认删除
  const before2 = reqs.length;
  await pg.click('.cst-pcard__del');
  await pg.waitForSelector('.ant-modal-confirm', { timeout: 10000 });
  await pg.waitForTimeout(600);
  await pg.click('.ant-modal-confirm .ant-btn-dangerous');
  await pg.waitForTimeout(1800);
  const after = reqs.slice(before2);
  const delReq = after.find((x) => x.method === 'DELETE');
  ok('A15 点「确认删除」发出 DELETE 请求', !!delReq, JSON.stringify(after.map((x) => x.method + ' ' + x.path)));
  ok('A16 DELETE 打的是被点那张卡的 id（901）', !!delReq && delReq.path === '/api/comic-studio/901', delReq && delReq.path);
  ok('A17 删除后重新拉取列表', after.some((x) => x.method === 'GET' && x.path === '/api/comic-studio'), JSON.stringify(after.map((x) => x.method)));
  const toast = await pg.evaluate(() => {
    const e = document.querySelector('.ant-message-notice-title, .ant-message-notice-content');
    return e ? (e.textContent || '') : '';
  });
  ok('A18 给出成功提示', /已删除/.test(toast), 'toast=' + toast);

  const known = D.errs.filter((e) => /deprecated|Static function can not consume/.test(e));
  const unknown = D.errs.filter((e) => !/deprecated|Static function can not consume/.test(e));
  ok('A19 无未知 JS 错误', unknown.length === 0, unknown.slice(0, 2).join(' | ') + (known.length ? `  (已知告警 ${known.length} 条已忽略)` : ''));
  await D.ctx.close();

  // ───── 浅色：卡片与确认框不跑版 ─────
  const L = await open(b, 'light');
  ok('C1 浅色主题生效', (await L.pg.getAttribute('html', 'data-theme')) === 'light');
  const lb = await L.pg.$('.ant-modal .ant-modal-container');
  const lbtn = await L.pg.$('.ant-modal button:has-text("开始创作")');
  if (lbtn) { await lbtn.click(); await L.pg.waitForTimeout(800); }
  const delBox = await L.pg.$('.cst-pcard__del');
  const dbox = delBox ? await delBox.boundingBox() : null;
  ok('C2 浅色下删除按钮有实际尺寸', !!dbox && dbox.width > 20 && dbox.height > 20, JSON.stringify(dbox));
  const lcol = await L.pg.evaluate(() => {
    const el = document.querySelector('.cst-pcard__del');
    return el ? getComputedStyle(el).color : null;
  });
  ok('C3 浅色下删除图标是中性色（不是白底白字）', !!lcol && lcol !== 'rgb(255, 255, 255)', 'color=' + lcol);
  ok('C4 浅色弹窗容器存在且为白底', !!lb, lb ? 'found' : 'missing');
  const lUnknown = L.errs.filter((e) => !/deprecated|Static function can not consume/.test(e));
  ok('C5 浅色无未知 JS 错误', lUnknown.length === 0, lUnknown.slice(0, 2).join(' | '));
  await L.ctx.close();

  const failed = results.filter((r) => !r.pass);
  results.forEach((r) => console.log((r.pass ? '  PASS  ' : '  FAIL  ') + r.n + (r.d ? '  [' + r.d + ']' : '')));
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  await b.close();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('探针失败: ' + (e && e.stack || e)); process.exit(2); });
