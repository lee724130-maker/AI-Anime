/**
 * 验证「登录页与后台内容同时显示」是不是 HMR 双根造成，而非路由 bug。
 * 做法：全新 context 注入一个 admin_token（AdminGuard 只做 atob 解 payload 查 exp，
 * 不验签名，所以本地可以用自造 JWT 过守卫），看 #root 有几个子节点、
 * 登录表单是否还在。
 */
const PW = process.env.PW || 'D:/AI-Anime/frontend/node_modules/playwright-core';
const EXE = process.env.EXE || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const pw = require(PW);

// 自造一个 exp 在未来的 JWT（仅本地过守卫用，不碰后端鉴权）
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fakeJwt = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: 1, username: 'admin', is_super_admin: true, exp: Math.floor(Date.now() / 1000) + 3600 })}.localsig`;

(async () => {
  const b = await pw.chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });

  // —— 场景 A：全新加载（等价于用户刷新页面）——
  const ctx1 = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx1.addInitScript((t) => {
    localStorage.setItem('admin_token', t);
    localStorage.setItem('admin_user', JSON.stringify({ id: 1, username: 'admin', is_super_admin: true }));
  }, fakeJwt);
  const p1 = await ctx1.newPage();
  await p1.goto('http://localhost:5174/admin/', { waitUntil: 'load', timeout: 60000 });
  await p1.waitForTimeout(3000);
  const a = await p1.evaluate(() => {
    const r = document.getElementById('root');
    const body = document.body.innerText || '';
    return {
      url: location.href,
      rootChildren: r ? r.children.length : -1,
      loginForms: document.querySelectorAll('form').length,
      hasLoginText: /管理员登录|请输入管理员账号/.test(body),
      hasDashboardText: /系统日志|API 密钥|用户管理|仪表/.test(body),
      menuItems: document.querySelectorAll('.ant-menu-item').length,
    };
  });
  console.log('=== 场景 A：全新加载（有 token）===');
  console.log('  URL = ' + a.url);
  console.log('  #root 子节点数 = ' + a.rootChildren + '   [1 = 正常单根；2 = 双根]');
  console.log('  form 数 = ' + a.loginForms + '   含登录页文字 = ' + a.hasLoginText);
  console.log('  含后台菜单文字 = ' + a.hasDashboardText + '   菜单项 = ' + a.menuItems);
  console.log('  结论 = ' + (!a.hasLoginText && a.rootChildren === 1 ? '路由正常，登录页已被替换 ✓' : '!! 登录页仍在或双根，另有原因'));
  await ctx1.close();

  // —— 场景 B：无 token，应被守卫踢回 /login ——
  const ctx2 = await b.newContext({ viewport: { width: 1440, height: 900 } });
  const p2 = await ctx2.newPage();
  await p2.goto('http://localhost:5174/admin/', { waitUntil: 'load', timeout: 60000 });
  await p2.waitForTimeout(2500);
  const b2 = await p2.evaluate(() => {
    const r = document.getElementById('root');
    return { url: location.href, rootChildren: r ? r.children.length : -1, forms: document.querySelectorAll('form').length };
  });
  console.log('');
  console.log('=== 场景 B：无 token ===');
  console.log('  URL = ' + b2.url + '   #root 子节点 = ' + b2.rootChildren + '   form = ' + b2.forms);
  console.log('  守卫生效 = ' + (/\/admin\/login/.test(b2.url) ? '✓ 已跳登录页' : '!! 未跳转'));
  await ctx2.close();

  await b.close();
})().catch((e) => { console.error('失败: ' + (e && e.stack || e)); process.exit(2); });
