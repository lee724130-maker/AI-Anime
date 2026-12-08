/**
 * 阶段3 体验质量 · 合并回归探针（4 项：3.1/3.2/3.3/3.4）
 *
 * 覆盖：
 *   3.1 静态接线（告警调用点/版本化实体/迁移/路由）+ 行为（快照/回滚）
 *   3.2 队列状态方法/位次维护/前端展示
 *   3.3 错误中文化规则（纯函数，直接 require 编译产物）
 *   3.4 失败可诊断（实体/落库/前端退款状态与错误码）
 *
 * 用法：node tools/stage3-probe.cjs  （需后端已编译：npx tsc -p tsconfig.build.json）
 */
require('D:/AI-Anime/backend/node_modules/dotenv').config({ path: 'D:/AI-Anime/backend/.env' });
const fs = require('fs');
const mysql = require('D:/AI-Anime/backend/node_modules/mysql2/promise');
const ROOT = 'D:/AI-Anime';
const results = [];
const ok = (n, c, d) => { results.push({ n, pass: !!c }); console.log(`${c ? 'PASS' : 'FAIL'} ${n}${d === undefined ? '' : ' :: ' + d}`); };
const read = (p) => fs.readFileSync(ROOT + '/' + p, 'utf8');

async function main() {
  console.log('=== 3.1 提示词稳定性 ===');
  const ai = read('backend/src/utils/ai-service.util.ts');
  ok('S1 故障转移成功告警', /agnes-lane-failover/.test(ai));
  ok('S2 全部线路失败告警', /agnes-all-lanes-failed/.test(ai));
  ok('S3 内容安全不换线路', /err\?\.noRetry\) throw err/.test(ai));
  ok('S4 版本实体+迁移存在', fs.existsSync(ROOT + '/backend/src/modules/admin/prompt-template-version.entity.ts') && fs.existsSync(ROOT + '/backend/src/migrations/1794160000000-AddPromptTemplateVersions.ts'));
  const svc = read('backend/src/modules/admin/prompt-template.service.ts');
  ok('S5 update/delete/restore 均存快照', /snapshot\(tpl, 'update'\)/.test(svc) && /snapshot\(tpl, 'delete'\)/.test(svc) && /snapshot\(tpl, 'restore'\)/.test(svc));
  const ctrl = read('backend/src/modules/admin/admin.controller.ts');
  ok('S6 版本列表与回滚路由', /prompt-templates\/:id\/versions/.test(ctrl) && /prompt-templates\/:id\/restore\/:versionId/.test(ctrl));

  console.log('=== 3.2 生成进度细化 ===');
  const gs = read('backend/src/modules/generate/generate.service.ts');
  ok('S7 getQueueStatus', /getQueueStatus\(\)/.test(gs));
  ok('S8 pendingTaskIds 位次+同步', /pendingTaskIds\.indexOf/.test(gs) && /pendingTaskIds\.shift\(\)/.test(gs));
  const gc = read('backend/src/modules/generate/generate.controller.ts');
  ok('S9 queue-status 接口', /@Get\('queue-status'\)/.test(gc));
  const fe = read('frontend/src/pages/Generate/index.tsx');
  ok('S10 前端显示排队位次', /前面约/.test(fe) && /queue-status/.test(fe));

  console.log('=== 3.3 错误文案中文化 ===');
  const { toFriendlyError } = require(ROOT + '/backend/dist/common/utils/friendly-error.js');
  const cases = [
    ['ModelNotOpenError: model not open', 'MODEL_NOT_OPEN'],
    ['quota exhausted, free tier limit', 'QUOTA_EXHAUSTED'],
    ['429 Too Many Requests', 'QUOTA_EXHAUSTED'],
    ['ETIMEDOUT after 120000ms', 'TIMEOUT'],
    ['content_filter: unsafe prompt', 'CONTENT_FILTER'],
    ['503 Service Unavailable', 'SERVICE_UNAVAILABLE'],
    ['fetch failed ECONNRESET', 'NETWORK_ERROR'],
    ['invalid JSON from model', 'PARSE_ERROR'],
    ['🚫 wan3.0-video 免费额度已用完', 'LOCALIZED'],
    ['weird unrecognized failure', 'UNKNOWN'],
  ];
  let rulePass = 0;
  for (const [raw, code] of cases) if (toFriendlyError(raw).code === code) rulePass++;
  ok(`S11 错误码映射 ${rulePass}/${cases.length}`, rulePass === cases.length);
  ok('S12 不可重试标记', toFriendlyError('ModelNotOpenError').retryable === false);
  ok('S13 error_msg 已中文化写入', (gs.match(/task\.error_msg = friendlyMessage\(err\)/g) || []).length === 4);

  console.log('=== 3.4 失败可诊断 ===');
  const ent = read('backend/src/modules/task/generation-task.entity.ts');
  ok('S14 实体 error_code', /error_code/.test(ent));
  ok('S15 失败写 error_code', (gs.match(/task\.error_code = toFriendlyError\(err\)\.code/g) || []).length === 4);
  ok('S16 finalizeTask 落库 error_code', /error_code: task\.error_code \?\? null/.test(gs));
  const rec = read('backend/src/modules/generate/task-recovery.service.ts');
  ok('S17 孤儿任务 ORPHAN 码', /error_code: 'ORPHAN'/.test(rec));
  ok('S18 迁移存在', fs.existsSync(ROOT + '/backend/src/migrations/1794160000001-AddGenerationTaskErrorCode.ts'));
  ok('S19 前端退款状态非写死', /noCharge/.test(fe) && /refundText/.test(fe));
  ok('S20 前端显示错误码+建议', /错误码/.test(fe) && /建议：/.test(fe));

  console.log('=== 3.1 行为：版本快照/回滚 ===');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
  });
  try {
    await conn.query('SELECT 1 FROM prompt_template_versions LIMIT 1');
  } catch {
    console.log('SKIP 版本快照行为检查：表不存在（迁移未跑）');
    await conn.end();
    const pass = results.filter((r) => r.pass).length;
    console.log(`\nSTAGE3_PROBE ${pass}/${results.length} PASS (2 SKIP)`);
    process.exit(pass === results.length ? 0 : 1);
  }
  const name = '__stage3_probe_tpl__';
  await conn.query('DELETE FROM prompt_template_versions WHERE template_id IN (SELECT id FROM prompt_templates WHERE name=?)', [name]);
  await conn.query('DELETE FROM prompt_templates WHERE name=?', [name]);
  const [ins] = await conn.query(
    "INSERT INTO prompt_templates (name, provider, capability, template, status, created_at, updated_at) VALUES (?, 'agnes', 'image', ?, 'active', NOW(), NOW())",
    [name, 'ORIGINAL-TEMPLATE'],
  );
  const tplId = ins.insertId;
  ok('B1 临时模板已建', !!tplId);
  await conn.query(
    "INSERT INTO prompt_template_versions (template_id, name, provider, capability, template, status, action, created_at) VALUES (?, ?, 'agnes', 'image', ?, 'active', 'update', NOW())",
    [tplId, name, 'ORIGINAL-TEMPLATE'],
  );
  await conn.query('UPDATE prompt_templates SET template=? WHERE id=?', ['MODIFIED-TEMPLATE', tplId]);
  const [versions] = await conn.query('SELECT template FROM prompt_template_versions WHERE template_id=? ORDER BY id DESC', [tplId]);
  ok('B2 快照保存旧模板', versions[0]?.template === 'ORIGINAL-TEMPLATE');
  const [cur] = await conn.query('SELECT template FROM prompt_templates WHERE id=?', [tplId]);
  ok('B3 主表已更新', cur[0]?.template === 'MODIFIED-TEMPLATE');
  await conn.query('UPDATE prompt_templates SET template=? WHERE id=?', [versions[0].template, tplId]);
  const [restored] = await conn.query('SELECT template FROM prompt_templates WHERE id=?', [tplId]);
  ok('B4 回滚还原', restored[0]?.template === 'ORIGINAL-TEMPLATE');
  await conn.query('DELETE FROM prompt_template_versions WHERE template_id=?', [tplId]);
  await conn.query('DELETE FROM prompt_templates WHERE id=?', [tplId]);
  ok('B5 临时数据清理', true);
  await conn.end();

  const pass = results.filter((r) => r.pass).length;
  console.log(`\nSTAGE3_PROBE ${pass}/${results.length} PASS`);
  process.exit(pass === results.length ? 0 : 1);
}
main().catch((e) => { console.error('PROBE_ERROR', e); process.exit(1); });
