/**
 * 阶段4 4.4：备份告警内部接口探针
 * 验证：无密钥 401 / 错密钥 401 / 正确密钥 200，且不影响主流程。
 * 用法：启动后端时带 BACKUP_ALERT_KEY=probe-alert-key-123
 */
const http = require('http');

const BASE = 'http://127.0.0.1:3000';
const KEY = process.env.BACKUP_ALERT_KEY || 'probe-alert-key-123';

function post(key, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) };
    if (key !== null) headers['X-Backup-Key'] = key;
    const req = http.request(`${BASE}/api/internal/backup-alert`, { method: 'POST', headers }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.write(data);
    req.end();
  });
}

(async () => {
  let pass = 0, fail = 0;
  const ok = (name, cond, detail) => {
    cond ? pass++ : fail++;
    console.log(`${cond ? 'PASS ' : 'FAIL '}${name}${detail ? ' :: ' + detail : ''}`);
  };

  const noKey = await post(null, { title: 'probe', detail: 'no key' });
  ok('无密钥拒绝 401', noKey.status === 401, `status=${noKey.status}`);

  const badKey = await post('wrong-key', { title: 'probe', detail: 'bad key' });
  ok('错密钥拒绝 401', badKey.status === 401, `status=${badKey.status}`);

  const noTitle = await post(KEY, { detail: 'no title' });
  ok('缺 title 拒绝 400', noTitle.status === 400, `status=${noTitle.status}`);

  // NestJS @Post 默认 201 CREATED；只要是非 4xx/5xx 即视为通过
  const good = await post(KEY, { title: '备份探针', detail: '这是一条端到端探针告警，可忽略' });
  ok('正确密钥通过', good.status >= 200 && good.status < 300, `status=${good.status} body=${good.body.slice(0, 40)}`);

  // 本地无 SMTP 收件人时 alert() 会静默跳过，但接口必须始终成功（告警不阻断）
  const again = await post(KEY, { title: '备份探针2', detail: '' });
  ok('重复调用不阻断', again.status >= 200 && again.status < 300, `status=${again.status}`);

  console.log(`BACKUP_ALERT_PROBE ${pass}/${pass + fail} PASS`);
  process.exit(fail ? 1 : 0);
})();
