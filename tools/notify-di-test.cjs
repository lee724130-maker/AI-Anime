/**
 * notify 模块的依赖注入与行为回归（批次N）
 *
 * 为什么需要它：notify 是给「静默失败」兜底的，如果它自己有问题却没被发现，
 * 就等于把故障从「没人知道」变成「以为有人知道」。所以三条硬规矩必须被
 * 行为级验证，而不是只看编译过不过：
 *   1. alert() 任何情况下都不向调用方抛异常；
 *   2. 同 key 节流 + 抑制计数；
 *   3. 发送串行化，且一次发送失败不会把队列卡死。
 *
 * 不 listen 端口、不等 @Timeout/@Interval 触发（脚本跑完就退出），
 * 所以不与本地 :3000 冲突，也不会真的去清磁盘或发邮件。
 *
 * 用法：
 *   node tools/notify-di-test.cjs [编译产物目录]
 *   默认 D:/AI-Anime/backend/dist
 */
const DIST = process.argv[2] || 'D:/AI-Anime/backend/dist';
const BACKEND = 'D:/AI-Anime/backend';
process.chdir(BACKEND);

(async () => {
  // require 是按「本文件所在目录」向上找 node_modules 的，process.chdir 改不了它。
  // 本文件在 tools/ 下，所以要显式从 backend 的 node_modules 取 @nestjs/testing。
  const { Test } = require(BACKEND + '/node_modules/@nestjs/testing');
  const { AppModule } = require(DIST + '/src/app.module.js');
  const { NotifyService } = require(DIST + '/src/modules/notify/notify.service.js');
  const { AIServiceUtil } = require(DIST + '/src/utils/ai-service.util.js');
  const { CleanupService } = require(DIST + '/src/modules/cleanup/cleanup.service.js');
  const { PaymentController } = require(DIST + '/src/modules/payment/payment.controller.js');

  const results = [];
  const ok = (n, c, d) => results.push({ n, pass: !!c, d: d === undefined ? '' : String(d) });
  const drain = (ms = 80) => new Promise(r => setTimeout(r, ms));

  console.log('=== 1. 编译整个 DI 容器（缺 provider 会在这里抛错）===');
  let moduleRef;
  try {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    ok('1 整个 AppModule 的依赖图可解析', true);
  } catch (e) {
    ok('1 整个 AppModule 的依赖图可解析', false, String(e.message).slice(0, 400));
    results.forEach(r => console.log((r.pass ? '  PASS  ' : '  FAIL  ') + r.n + (r.d ? '  [' + r.d + ']' : '')));
    process.exit(1);
  }

  console.log('=== 2. 四个新接线点都能取到实例 ===');
  for (const [name, tok] of [['NotifyService', NotifyService], ['AIServiceUtil', AIServiceUtil], ['CleanupService', CleanupService], ['PaymentController', PaymentController]]) {
    try {
      ok(`2 ${name} 已实例化`, !!moduleRef.get(tok, { strict: false }));
    } catch (e) {
      ok(`2 ${name} 已实例化`, false, e.message.slice(0, 200));
    }
  }

  const notify = moduleRef.get(NotifyService, { strict: false });
  console.log('=== 3. 三条硬规矩 ===');

  // 3a~3c 未配置收件人
  let sent = 0;
  notify.sendMail = async () => { sent++; };
  notify.throttle.clear();
  notify.warnedNoRecipient = false;
  let threw = false;
  try { await notify.alert('t-noop', '无收件人', 'x'); } catch (e) { threw = true; }
  ok('3a 未配置收件人时 alert 不抛异常', !threw);
  ok('3b 无收件人时确实没发信', sent === 0, 'sent=' + sent);
  ok('3c 无收件人只 warn 一次', notify.warnedNoRecipient === true);

  // 3d~3h 节流与抑制计数
  notify.dataSource = { query: async () => [{ config_value: 'ops@example.com' }] };
  process.env.SMTP_USER = 'fake@example.com';
  process.env.SMTP_PASS = 'fake-pass';
  notify.warnedNoRecipient = false;
  notify.throttle.clear();
  let lastText = '', lastSubject = '';
  notify.sendMail = async (to, subject, text) => { sent++; lastText = text; lastSubject = subject; };
  await notify.alert('t-throttle', '额度耗尽', '第一条');
  await drain();
  ok('3d 首条告警进入发送', sent === 1, 'sent=' + sent);
  await notify.alert('t-throttle', '额度耗尽', '第二条应被抑制');
  await drain();
  ok('3e 同 key 在节流窗口内被抑制', sent === 1, 'sent=' + sent);
  ok('3f 抑制计数被累计', notify.throttle.get('t-throttle').suppressed === 1,
     'suppressed=' + notify.throttle.get('t-throttle').suppressed);
  notify.throttle.get('t-throttle').at = Date.now() - 16 * 60 * 1000;
  await notify.alert('t-throttle', '额度耗尽', '第三条');
  await drain();
  ok('3g 窗口过期后重新发送', sent === 2, 'sent=' + sent);
  ok('3h 正文带上被抑制次数', /已被抑制 1 次/.test(lastText), lastText.replace(/\n/g, ' | ').slice(0, 150));
  ok('3i 主题带统一前缀', /^\[AI-Anime 告警\]/.test(lastSubject), lastSubject);

  // 2026-12-03 第一封真实告警发到用户邮箱后发现的四个可读性问题，这里立成门禁
  ok('3h2 时间同时给出 UTC 与本地时间（原来只有 ISO，运维要心算时区）',
     /Z（本地 /.test(lastText), lastText.split('\n')[0]);
  ok('3h3 主机名不再是 unknown（原来读 process.env.HOSTNAME，pm2 进程里没有）',
     /^主机：(?!unknown).+/m.test(lastText), (lastText.match(/^主机：.*$/m) || [''])[0]);

  // 3j 不同 key 互不干扰
  notify.throttle.clear();
  await notify.alert('t-keyA', 'A 故障', 'a');
  await notify.alert('t-keyB', 'B 故障', 'b');
  await drain();
  ok('3j 不同 key 各自独立发送（不会被彼此抑制）', sent >= 4, 'sent=' + sent);

  // 3k~3l 取件人时查库抛错 → 退回环境变量，且不冒泡
  notify.dataSource = { query: async () => { throw new Error('DB down'); } };
  process.env.NOTIFY_ALERT_EMAIL = 'fallback@example.com';
  let got = null;
  try { got = await notify.getRecipient(); } catch (e) { got = 'THREW:' + e.message; }
  ok('3k 查库抛错时 getRecipient 不抛异常', !String(got).startsWith('THREW:'), String(got));
  ok('3l 查库失败时退回 NOTIFY_ALERT_EMAIL', got === 'fallback@example.com', 'got=' + got);
  threw = false;
  try { await notify.alert('t-dberr', '查库失败的兜底', 'x'); } catch (e) { threw = true; }
  ok('3m 查库抛错时 alert 仍不向业务抛异常', !threw);

  // 3n~3p 发送失败不卡死串行队列
  notify.dataSource = { query: async () => [{ config_value: 'ops@example.com' }] };
  notify.throttle.clear();
  notify.sendMail = async () => { throw new Error('SMTP refused'); };
  threw = false;
  try { await notify.alert('t-send', '发送失败', 'x'); await drain(); } catch (e) { threw = true; }
  ok('3n SMTP 抛错不会冒泡到业务', !threw);
  const before = sent;
  notify.throttle.clear();
  notify.sendMail = async () => { sent++; };
  await notify.alert('t-after-fail', '失败之后还能发', 'x');
  await drain();
  ok('3o 一次发送失败不会把串行队列卡死', sent === before + 1, `before=${before} after=${sent}`);

  // 3p 队列里前一条还在飞时，后一条必须排队而不是并发
  notify.throttle.clear();
  let concurrency = 0, maxConcurrency = 0;
  notify.sendMail = async () => {
    concurrency++; maxConcurrency = Math.max(maxConcurrency, concurrency);
    await new Promise(r => setTimeout(r, 60));
    concurrency--;
  };
  await Promise.all([
    notify.alert('t-c1', '并发测试1', 'x'),
    notify.alert('t-c2', '并发测试2', 'x'),
    notify.alert('t-c3', '并发测试3', 'x'),
  ]);
  await drain(400);
  ok('3p 发送严格串行（最大并发 = 1，防 SMTP 连接风暴）', maxConcurrency === 1, 'maxConcurrency=' + maxConcurrency);

  console.log('=== 4. 磁盘检查在非 Linux 应直接跳过 ===');
  notify.throttle.clear();
  let diskSent = 0;
  notify.sendMail = async () => { diskSent++; };
  await notify.checkDisk();
  await drain();
  ok('4 非 Linux 环境跳过 df 检查', process.platform !== 'win32' || diskSent === 0,
     'platform=' + process.platform + ' sent=' + diskSent);

  const failed = results.filter(r => !r.pass);
  console.log('');
  results.forEach(r => console.log((r.pass ? '  PASS  ' : '  FAIL  ') + r.n + (r.d ? '  [' + r.d + ']' : '')));
  console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('测试脚本失败: ' + (e && e.stack || e)); process.exit(2); });
