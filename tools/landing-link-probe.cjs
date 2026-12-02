/**
 * Landing 链接化改造的回归探针（批次 M）
 *
 * 为什么需要它：把 <button>/<div onclick> 换成 <a href> 有三个不肉眼可见的风险——
 *   1. <a> 默认 inline，height/padding 行为与 <button> 不同；
 *   2. <a> 默认带下划线；
 *   3. <button> 用 UA 字体（Chrome=Arial），<a> 继承 :root 的 -apple-system/Segoe UI
 *      —— 本项目没有 button{font-family:inherit} 重置，所以字形真的会变。
 * 因此改之前先量基线，改之后逐属性 + 逐包围盒 diff，要求差异为 0。
 *
 * 与 tools/probe-ui.cjs 的关键区别：**故意不注入 localStorage.token**，
 * 因为 Landing 的 /dashboard、/order 入口在 isAuthed 分支里，
 * 注入 token 会渲染成登录态，就测不到 Googlebot 实际看到的那半边 DOM。
 *
 * 用法：
 *   $env:PW="D:/AI-Anime/frontend/node_modules/playwright-core"
 *   $env:EXE="C:/Program Files/Google/Chrome/Application/chrome.exe"
 *   node tools/landing-link-probe.cjs baseline   # 改之前跑
 *   node tools/landing-link-probe.cjs after      # 改之后跑
 *   node tools/landing-link-probe.cjs diff       # 比对，非 0 退出即有视觉回归
 */
const fs = require('fs');
const path = require('path');
const PW = process.env.PW || 'D:/AI-Anime/frontend/node_modules/playwright-core';
const EXE = process.env.EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE || 'http://localhost:5173/';
const OUT_DIR = path.join(__dirname, '..', '.probe-out');
const pw = require(PW);

// 被改造元素的选择器（button 与 a 共用同一套 class，所以改名不影响）
const SELECTORS = [
  '.lp-topbar__brand',
  '.lp-topbar__navlink',
  '.lp-topbar__signup',
  // 登录按钮没有专用 class，按 antd 的 .ant-btn-text 定位；改造前后都是同一个元素
  '.lp-topbar__right .ant-btn-text',
  '.lp-hero__btn',
  '.lp-hero__btn--ghost',
  '.lp-plan__buy',
  '.lp-mbar__btn',
  '.lp-mbar__btn--ghost',
];
const PROPS = [
  'display', 'position', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight',
  'letterSpacing', 'textTransform', 'textAlign', 'color', 'backgroundColor',
  'backgroundImage', 'borderTopWidth', 'borderTopStyle', 'borderTopColor',
  'borderRadius', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'textDecorationLine',
  'textDecorationColor', 'boxShadow', 'cursor', 'alignItems', 'justifyContent',
  'flexGrow', 'flexShrink', 'flexBasis', 'opacity', 'visibility', 'overflow',
  'height', 'width',
];
// <button> 的 UA 样式自带文字垂直居中，<a> 没有；要复刻必须 display:flex + 居中，
// 所以 display / alignItems / justifyContent 三项必然变化。真正的判据是**包围盒与
// 字体/颜色/内边距/边框完全一致**，这三项单独统计为"预期差异"，不计入回归。
const ALLOWED_DIFF = new Set(['display', 'alignItems', 'justifyContent']);
const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];
const THEMES = ['dark', 'light'];

async function snap(pg, theme) {
  return pg.evaluate(({ SELECTORS, PROPS, theme }) => {
    const out = { themeAttr: document.documentElement.getAttribute('data-theme'), els: {}, links: [], jsErrors: [] };
    for (const sel of SELECTORS) {
      const el = document.querySelector(sel);
      if (!el) { out.els[sel] = null; continue; }
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const rec = { tag: el.tagName.toLowerCase(), box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
      for (const p of PROPS) rec[p] = cs[p];
      out.els[sel] = rec;
    }
    // 可抓取链接：Googlebot 只认带 href 的 <a>
    for (const a of document.querySelectorAll('a[href]')) {
      const vis = a.offsetParent !== null || getComputedStyle(a).position === 'fixed';
      out.links.push({ href: a.getAttribute('href'), text: (a.textContent || '').trim().slice(0, 24), visible: vis });
    }
    return out;
  }, { SELECTORS, PROPS, theme });
}

(async () => {
  const mode = process.argv[2] || 'baseline';
  if (mode === 'diff') {
    const a = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'landing-baseline.json'), 'utf8'));
    const b = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'landing-after.json'), 'utf8'));
    let bad = 0, allowed = 0;
    const newLinks = [];
    for (const v of Object.keys(b)) {
      for (const t of Object.keys(b[v])) {
        const B = b[v][t], A = a[v] && a[v][t];
        if (!A) { console.log(`!! ${v}/${t} 基线缺失`); bad++; continue; }
        if (B.themeAttr !== t) { console.log(`!! ${v}/${t} 主题不符：实际 ${B.themeAttr}`); bad++; }
        for (const sel of Object.keys(B.els)) {
          const x = A.els[sel], y = B.els[sel];
          if (!x && !y) continue;
          if (!x || !y) { console.log(`!! ${v}/${t} ${sel} 存在性变了 ${x ? '有' : '无'} -> ${y ? '有' : '无'}`); bad++; continue; }
          for (const p of Object.keys(y)) {
            if (p === 'tag') continue;                       // tag 是我们故意改的
            if (ALLOWED_DIFF.has(p)) { allowed++; continue; } // flex 复刻 button 居中，必然变
            if (JSON.stringify(x[p]) !== JSON.stringify(y[p])) {
              console.log(`!! ${v}/${t} ${sel} .${p}: ${JSON.stringify(x[p])} -> ${JSON.stringify(y[p])}`);
              bad++;
            }
          }
        }
        const ha = new Set((A.links || []).map(l => l.href));
        for (const l of B.links || []) if (!ha.has(l.href)) newLinks.push(`${v}/${t} -> ${l.href}`);
      }
    }
    console.log('\n新增可抓取链接：');
    (newLinks.length ? [...new Set(newLinks)] : ['  (无)']).forEach(s => console.log('  ' + s));
    console.log(`\n预期差异（display/alignItems/justifyContent，<a> 用 flex 复刻 button 居中必然变）= ${allowed}`);
    console.log(`视觉属性回归（含包围盒 box）= ${bad}`);
    process.exit(bad ? 1 : 0);
  }

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  const b = await pw.chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  const result = {};
  for (const vp of VIEWPORTS) {
    result[vp.name] = {};
    for (const theme of THEMES) {
      const ctx = await b.newContext({ viewport: { width: vp.width, height: vp.height } });
      // 只设主题与公告已读；故意不设 token/user —— 保持爬虫视角
      await ctx.addInitScript(t => {
        localStorage.setItem('frontend-theme', t);
        localStorage.setItem('tn_dismissed_1', '1');
      }, theme);
      const pg = await ctx.newPage();
      const errs = [];
      pg.on('pageerror', e => errs.push(String(e).slice(0, 160)));
      pg.on('console', m => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 160)); });
      await pg.goto(BASE, { waitUntil: 'load', timeout: 45000 });
      await pg.waitForTimeout(2500);
      const s = await snap(pg, theme);
      s.jsErrors = errs;
      result[vp.name][theme] = s;
      const al = s.links.filter(l => l.visible).length;
      console.log(`  ${vp.name}/${theme}: theme=${s.themeAttr} 可抓取<a href>=${s.links.length}(可见 ${al}) 元素=${Object.values(s.els).filter(Boolean).length}/${SELECTORS.length} JSerr=${errs.length}`);
      await ctx.close();
    }
  }
  await b.close();
  const f = path.join(OUT_DIR, `landing-${mode}.json`);
  fs.writeFileSync(f, JSON.stringify(result, null, 1), 'utf8');
  console.log('\n写入 ' + f);
})().catch(e => { console.error('探针失败: ' + (e && e.stack || e)); process.exit(2); });
