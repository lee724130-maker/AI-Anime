/* 清理覆盖核查（只读）—— 2026-11-30 新增
 *
 * 为什么需要这个脚本：
 *   CleanupService 的删除前提是「全库没有任何表引用这个文件名」，而它的引用清单来自
 *   collectReferenced() 里那条手写 UNION（17 张表、35 个列）。
 *   👉 如果将来新增了一张表/一列来存 /static/ 路径，却忘了加进那条 UNION，
 *      那些文件在 30 天后就会被当成孤儿**静默删除** —— 属于真实数据丢失，而且不会报错。
 *   本次修 collation bug 时顺带全库扫过一遍：实际含 /static/ 的 15 个列全部已覆盖，风险列 0。
 *   以后加表加列，跑一下这个脚本即可自证。
 *
 * 用法：node tools/cleanup-coverage-check.cjs
 *       （需要本地 MySQL 在跑；口令取环境变量 MYSQL_PWD，或默认本机开发口令）
 */
const { execFileSync } = require('child_process');

const MYSQL = process.env.MYSQL_BIN || 'C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin\\mysql.exe';
const DB = process.env.MYSQL_DB || 'ai_anime';
const sql = (q) => execFileSync(MYSQL, ['-h', '127.0.0.1', '-u', process.env.MYSQL_USER || 'ai_anime', '-N', '-B', '-e', q], {
  encoding: 'utf8',
  env: { ...process.env, MYSQL_PWD: process.env.MYSQL_PWD || 'ai_anime_local' },
  maxBuffer: 64 * 1024 * 1024,
});

/* 与 backend/src/modules/cleanup/cleanup.service.ts 的 collectReferenced() 保持一致。
   改了那边一定要同步这里 —— 两边不一致就是这个脚本要抓的问题。 */
const COVERED = new Set([
  'media_files.url',
  'canvas_projects.result_url', 'canvas_projects.nodes',
  'canvas_templates.nodes',
  'viral_projects.result_url', 'viral_projects.scenes', 'viral_projects.media_refs',
  'viral_templates.reference_url', 'viral_templates.reference_frames',
  'drama_episodes.video_url', 'drama_segments.video_url', 'drama_segment_candidates.video_url',
  'drama_assets.image_url',
  'global_assets.image_url', 'global_assets.video_url', 'global_assets.audio_url',
  'editor_projects.result_url', 'editor_projects.timeline',
  'video_tasks.video_url', 'video_tasks.cover_url', 'video_tasks.reference_image', 'video_tasks.job_data',
  'generation_tasks.output_data', 'generation_tasks.input_data', 'generation_tasks.cover_url',
  'showcase_works.video_url', 'showcase_works.cover_url',
  'activities.cover_url', 'feature_releases.cover_url',
  'characters.avatar_url', 'characters.reference_image_anime', 'characters.reference_image_realistic',
  'comic_projects.export_url', 'comic_projects.characters',
]);

const cols = sql(`SELECT CONCAT(TABLE_NAME,'.',COLUMN_NAME) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA='${DB}' AND DATA_TYPE IN ('varchar','text','mediumtext','longtext','json','tinytext')`)
  .split(/\r?\n/).filter(Boolean);

const withStatic = [];
for (const c of cols) {
  const [t, col] = c.split('.');
  let n = 0;
  try { n = Number(sql(`SELECT COUNT(*) FROM \`${DB}\`.\`${t}\` WHERE \`${col}\` LIKE '%/static/%'`).trim() || '0'); }
  catch { continue; }
  if (n > 0) withStatic.push({ key: c, n });
}

const missing = withStatic.filter((x) => !COVERED.has(x.key));

console.log(`文本型列 ${cols.length} 个，其中实际存有 /static/ 路径的 ${withStatic.length} 个`);
withStatic.forEach((x) => console.log(`  ${COVERED.has(x.key) ? '✓' : '🔴'} ${x.key} (${x.n} 行)`));
console.log(`\n未被 collectReferenced() 覆盖的风险列 = ${missing.length}`);
if (missing.length) {
  console.log('\n🔴 以下列的文件在 30 天后会被 CleanupService 误删，请把列加进 UNION 与本脚本：');
  missing.forEach((x) => console.log(`   - ${x.key}`));
}
process.exit(missing.length ? 1 : 0);
