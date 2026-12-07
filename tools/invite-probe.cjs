/**
 * 阶段2 · 2.4 邀请裂变端到端探针
 *
 * 前置：后端已在 127.0.0.1:3000 运行，本地 MySQL/Redis 可用。
 * 做法：直接往 Redis 写注册验证码（跳过真实邮件），走真实 HTTP 注册/查询接口，
 *       再从 MySQL 回读 credits / invited_by 校验奖励与幂等。
 *
 * 用法：node tools/invite-probe.cjs
 */
require('D:/AI-Anime/backend/node_modules/dotenv').config({ path: 'D:/AI-Anime/backend/.env' });
const mysql = require('D:/AI-Anime/backend/node_modules/mysql2/promise');
const { createClient } = require('D:/AI-Anime/backend/node_modules/redis');

const API = process.env.API || 'http://127.0.0.1:3000';
const results = [];
const ok = (n, c, d) => {
  results.push({ n, pass: !!c });
  console.log(`${c ? 'PASS' : 'FAIL'} ${n}${d === undefined ? '' : ' :: ' + d}`);
};

async function main() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
  const redis = createClient({
    url: `redis://${process.env.REDIS_HOST || 'localhost'}:${process.env.REDIS_PORT || 6379}/${process.env.REDIS_DB || 0}`,
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
  });
  redis.on('error', () => {});
  await redis.connect();

  // 清场：只删探针前缀账号，绝不触碰真实用户
  const stamp = Date.now().toString(36);
  await conn.query("DELETE FROM users WHERE username LIKE '__inviteprobe_%' OR email LIKE '__inviteprobe_%'");
  ok('T0 清理历史探针账号（不影响真实用户）', true);

  const reg = async (tag, inviteCode) => {
    const username = `__inviteprobe_${tag}_${stamp}`;
    const email = `__inviteprobe_${tag}_${stamp}@example.com`;
    const code = '135790';
    await redis.set(`email_code:${email}`, `${code}|${Date.now() + 300000}`, { EX: 300 });
    const payload = { username, email, code, password: 'Probe@12345' };
    if (inviteCode !== undefined) payload.invite_code = inviteCode;
    const res = await fetch(`${API}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body, username, email };
  };
  const userOf = async (id) => {
    const [r] = await conn.query('SELECT id, credits, invite_code, invited_by FROM users WHERE id=?', [id]);
    return r[0];
  };
  const inviteOf = async (token) => {
    const res = await fetch(`${API}/api/user/invite`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };

  // ── A：普通注册 ──
  const a = await reg('A');
  ok('A1 新用户注册成功', a.status === 201 || a.status === 200, `status=${a.status} ${a.body?.message || ''}`);
  if (!a.body?.access_token) throw new Error('A 注册未拿到 token，终止');
  const aId = a.body.user.id;
  const aToken = a.body.access_token;
  let aRow = await userOf(aId);
  ok('A2 基础注册送 100 积分', aRow.credits === 100, `credits=${aRow.credits}`);
  ok('A3 注册即生成 8 位邀请码', /^[A-HJ-NP-Z2-9]{8}$/.test(aRow.invite_code || ''), `code=${aRow.invite_code}`);

  // ── 我的邀请信息 ──
  const ia = await inviteOf(aToken);
  ok('B1 GET /api/user/invite 200', ia.status === 200, `status=${ia.status}`);
  ok('B2 返回本人邀请码', ia.body.invite_code === aRow.invite_code);
  ok('B3 初始邀请人数 0', ia.body.invited_count === 0, `count=${ia.body.invited_count}`);
  ok('B4 奖励口径 50', ia.body.reward === 50, `reward=${ia.body.reward}`);
  ok('B5 分享链接格式正确', ia.body.share_url === `/register?invite=${aRow.invite_code}`, ia.body.share_url);

  // ── B：用 A 的邀请码注册 ──
  const b = await reg('B', aRow.invite_code);
  ok('C1 邀请注册成功', b.status === 201 || b.status === 200, `status=${b.status}`);
  const bId = b.body.user.id;
  let bRow = await userOf(bId);
  aRow = await userOf(aId);
  ok('C2 被邀请人 100+50=150', bRow.credits === 150, `B credits=${bRow.credits}`);
  ok('C3 邀请人 100+50=150', aRow.credits === 150, `A credits=${aRow.credits}`);
  ok('C4 invited_by 绑定邀请人 id', bRow.invited_by === aId, `B.invited_by=${bRow.invited_by}`);
  ok('C5 B 也有自己的邀请码', /^[A-HJ-NP-Z2-9]{8}$/.test(bRow.invite_code || ''), `code=${bRow.invite_code}`);

  const ia2 = await inviteOf(aToken);
  ok('C6 邀请人数更新为 1', ia2.body.invited_count === 1, `count=${ia2.body.invited_count}`);

  // ── C：无效邀请码不阻断注册 ──
  const c = await reg('C', 'INVALID1');
  ok('D1 无效邀请码仍可注册', c.status === 201 || c.status === 200, `status=${c.status}`);
  const cRow = await userOf(c.body.user.id);
  ok('D2 无效码不发奖励', cRow.credits === 100 && cRow.invited_by === null, `credits=${cRow.credits} invited_by=${cRow.invited_by}`);
  aRow = await userOf(aId);
  ok('D3 邀请人积分未被误加', aRow.credits === 150, `A credits=${aRow.credits}`);

  // ── D：同一邀请码第二人 ──
  const d = await reg('D', aRow.invite_code);
  ok('E1 第二位被邀请人注册成功', d.status === 201 || d.status === 200);
  const dRow = await userOf(d.body.user.id);
  aRow = await userOf(aId);
  ok('E2 邀请人再次 +50', aRow.credits === 200, `A credits=${aRow.credits}`);
  ok('E3 第二位被邀请人 +50', dRow.credits === 150, `D credits=${dRow.credits}`);
  const ia3 = await inviteOf(aToken);
  ok('E4 邀请人数更新为 2', ia3.body.invited_count === 2, `count=${ia3.body.invited_count}`);

  // ── 重复注册（同邮箱同验证码已消费）不得重复加分 ──
  const dup = await reg('D', aRow.invite_code);
  ok('F1 重复邮箱/用户名注册被拒', dup.status === 409, `status=${dup.status}`);
  aRow = await userOf(aId);
  ok('F2 重复注册不重复发奖', aRow.credits === 200, `A credits=${aRow.credits}`);

  // ── 大小写不一致的邀请码视为无效，但不阻断 ──
  const e = await reg('E', aRow.invite_code.toLowerCase());
  ok('G1 小写邀请码不阻断注册', e.status === 201 || e.status === 200, `status=${e.status}`);
  const eRow = await userOf(e.body.user.id);
  aRow = await userOf(aId);
  // 后端显式 toUpperCase 归一化，大小写行为跨 collation 一致：小写码应正常生效
  ok('G2 小写码归一化后奖励仍生效', eRow.credits === 150 && aRow.credits === 250, `E=${eRow.credits} A=${aRow.credits}`);

  // ── 收尾：清场 ──
  await conn.query("DELETE FROM users WHERE username LIKE '__inviteprobe_%' OR email LIKE '__inviteprobe_%'");
  await conn.end();
  await redis.quit();

  const pass = results.filter((r) => r.pass).length;
  console.log(`\nINVITE_PROBE ${pass}/${results.length} PASS`);
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('PROBE_ERROR', e);
  process.exit(1);
});
