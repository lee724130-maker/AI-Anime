import { Injectable, Logger } from '@nestjs/common';
import { Interval, Timeout } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DistributedLockService } from '../../common/services/distributed-lock.service';
import { NotifyService } from '../notify/notify.service';
import * as fs from 'fs';
import * as path from 'path';

const TEMP_DIR_PREFIXES = ['viral_frames_', 'viral_analyze_', 'viral_gen_', 'viral_reg_', 'canvas_gen_', 'editor_gen_'];
const COMIC_DIR_PREFIX = 'comic-';             // 漫画工作室导出目录（comic-<id>/）
const STALE_FILE_EXT = /\.(mp4|webm|mov|mkv|jpg|jpeg|png|webp|gif|mp3|m4a|wav|zip)$/i;
const TEMP_DIR_AGE = 2 * 60 * 60 * 1000;      // temp dirs older than 2h (crash leftovers)
const RESULT_FILE_AGE = 30 * 24 * 60 * 60 * 1000; // unreferenced result files older than 30 days
/** 清理周期：每 6 小时一轮（与原裸 setInterval 一致） */
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 锁 TTL 3 小时：远大于正常一轮耗时，又只在 6 小时周期的前半段独占，不会挡掉下一轮 */
const CLEANUP_LOCK_TTL_SEC = 3 * 60 * 60;

/**
 * Periodic output/ hygiene:
 * - deletes crashed leftover temp dirs (viral_frames_ / viral_analyze_ / canvas_gen_ etc.) older than 2h
 * - deletes unreferenced viral_source_*.mp4 older than 2h
 * - deletes stale unreferenced result files (canvas_result_/viral_result_/scene/upload/...) older than 30 days
 * - files referenced by ANY table (projects/templates/media/drama assets) are NEVER deleted
 *
 * ⚠️ 维护警告：下面 collectReferenced() 那条 UNION 是**手写的表.列清单**。
 *    将来新增任何存 /static/ 路径的表或列，必须同时加进那条 UNION，
 *    否则那些文件满 30 天后会被当成孤儿**静默删除**（不报错、不可恢复）。
 *    自检命令：`node tools/cleanup-coverage-check.cjs`（全库扫一遍有没有漏登记的列，退出码非 0 即有漏）。
 *    2026-11-30 实测：当前存有 /static/ 的 15 个列全部已覆盖，风险列 0。
 *
 * 2026-10-29：定时从构造器里的裸 setInterval 迁到 ScheduleModule（停机自动回收），
 * 首轮从「构造时就跑」改成「启动后 30s 再跑」——原来的写法会在应用还没起完、
 * TypeORM 还在建表/跑迁移的时候就抢 DB，属于无谓撞车。
 */
@Injectable()
export class CleanupService {
  private readonly logger = new Logger(CleanupService.name);
  private readonly outputDir: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly lock: DistributedLockService,
    private readonly notify: NotifyService,
  ) {
    this.outputDir = path.resolve(process.cwd(), 'output');
  }

  @Timeout(30_000)
  async initialCleanup() {
    await this.tick('startup');
  }

  @Interval(CLEANUP_INTERVAL_MS)
  async scheduledCleanup() {
    await this.tick('interval');
  }

  /** 一轮清理：抢不到锁 = 别的实例或上一轮还在跑，直接跳过（清理是幂等的，谁跑都一样） */
  private async tick(reason: 'startup' | 'interval') {
    const ran = await this.lock.runExclusive('output-cleanup', CLEANUP_LOCK_TTL_SEC, () => this.run());
    if (!ran) this.logger.log(`[cleanup] ${reason} 本轮跳过（锁被占用或上一轮未结束）`);
  }

  private async run() {
    try {
      if (!fs.existsSync(this.outputDir)) return;
      // Referenced names MUST be collected successfully before deleting
      // anything; a failed collection would empty the whitelist and could
      // delete files still referenced by DB rows (e.g. template frames/sources)
      let referenced: { files: Set<string>; dirs: Set<string> };
      try {
        referenced = await this.collectReferenced();
      } catch (err: any) {
        this.logger.warn(`引用收集失败，本轮清理中止（保护被引用文件）: ${err.message}`);
        // 2026-11-30 的教训：一个 collation 不兼容让这条 UNION 查询整条打挂，
        // 清理静默停摆数周，日志里只有 warn，没人知道。中止本身是正确的保护行为，
        // 但"保护性中止"和"永久停摆"在人眼里是同一件事 —— 必须喊出来。
        void this.notify.alert(
          'cleanup-abort',
          '文件清理连续中止，磁盘在只增不减',
          `collectReferenced() 抛错，本轮清理已跳过（这是保护被引用文件的正确行为，` +
          `但若持续发生等于清理功能失效）。\n错误：${err.message}\n` +
          `历史同类故障：MySQL 5.7 不支持 utf8mb4_0900_ai_ci，跨库 UNION 必须逐列显式 COLLATE。`,
        );
        return;
      }
      const now = Date.now();
      let removed = 0;
      const entries = fs.readdirSync(this.outputDir, { withFileTypes: true });
      for (const e of entries) {
        const fullPath = path.join(this.outputDir, e.name);
        // 引用集合统一转小写存储，比较时同样转小写（Linux 文件系统大小写敏感）
        const lowerName = e.name.toLowerCase();
        if (e.isDirectory()) {
          if (e.name.startsWith(COMIC_DIR_PREFIX)) {
            // 漫画产物目录：逐个文件清理 30 天未修改且无引用的（sheet_*.png / export zip 被引用则保留），
            // 文件清完后删空目录。绝不整目录 rm —— 里面可能同时有被引用的 sheet 图和过期 zip。
            removed += this.cleanComicDir(fullPath, referenced.files, now);
            continue;
          }
          if (!TEMP_DIR_PREFIXES.some((p) => e.name.startsWith(p))) continue;
          if (referenced.dirs.has(lowerName)) continue; // referenced → never delete
          try {
            const stat = fs.statSync(fullPath);
            if (now - stat.mtimeMs >= TEMP_DIR_AGE) {
              fs.rmSync(fullPath, { recursive: true, force: true });
              removed++;
              this.logger.log(`清理孤儿临时目录: ${e.name}`);
            }
          } catch { /* ignore */ }
          continue;
        }
        if (!e.isFile() || !STALE_FILE_EXT.test(e.name)) continue;
        if (referenced.files.has(lowerName)) continue; // referenced → never delete
        try {
          const stat = fs.statSync(fullPath);
          const isSource = e.name.startsWith('viral_source_');
          const age = now - stat.mtimeMs;
          if (isSource ? age >= TEMP_DIR_AGE : age >= RESULT_FILE_AGE) {
            fs.rmSync(fullPath, { force: true });
            removed++;
            this.logger.log(`清理${isSource ? '无引用源视频' : '无引用历史成片'}: ${e.name}`);
          }
        } catch { /* ignore */ }
      }
      if (removed > 0) this.logger.log(`output/ 清理完成，共移除 ${removed} 项`);
    } catch (err: any) {
      this.logger.warn(`output/ 清理失败: ${err.message}`);
    }
  }

  /**
   * 清理单个 comic-<id>/ 目录：只删「30 天未修改 且 文件名不在引用集合」的产物。
   * 被引用的 sheet_*.png（角色设定本基准）与 export zip（export_url）一律保留。
   * 全部文件清完后删除空目录。返回清理的文件数。
   */
  private cleanComicDir(dirPath: string, referencedFiles: Set<string>, now: number): number {
    let removed = 0;
    try {
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue; // 只处理平铺文件，不递归子目录（comic 目录本就是平的）
        const lower = entry.name.toLowerCase();
        if (referencedFiles.has(lower)) continue; // 被 DB 引用 → 永不删
        try {
          const stat = fs.statSync(path.join(dirPath, entry.name));
          if (now - stat.mtimeMs >= RESULT_FILE_AGE) {
            fs.rmSync(path.join(dirPath, entry.name), { force: true });
            removed++;
            this.logger.log(`清理无引用漫画产物: ${path.basename(dirPath)}/${entry.name}`);
          }
        } catch { /* ignore */ }
      }
      // 文件都清完后，若目录空了也删掉
      if (fs.readdirSync(dirPath).length === 0) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
    return removed;
  }

  /**
   * Collect every /static/xxx basename (files) and viral_frames_xxx dir name
   * referenced by any table. Throws on SQL failure so callers abort cleanup.
   */
  private async collectReferenced(): Promise<{ files: Set<string>; dirs: Set<string> }> {
    const files = new Set<string>();
    const dirs = new Set<string>();
     /* ⚠️ 每个分支都必须显式 COLLATE —— 修掉一个静默了很久的真 bug（2026-11-30）。
        现象：后端启动日志一直有
          [CleanupService] 磁盘空间检查失败，已跳过本轮清理: Illegal mix of collations for operation 'UNION'
        也就是在**带 comic_projects 分支的版本**上，磁盘自动清理从来没真正跑过。
        根因（实测复现 ERROR 1271）：comic_projects 是后期为漫画工作室建的，排序规则是
        utf8mb4_unicode_ci，与库里其余表的默认排序规则不一致，而它的 export_url / characters
        也在这个 UNION 里 → MySQL 拒绝混合排序规则。
        为什么给**所有**分支都加 COLLATE，而不是只加出错那两个：
        只修那两个的话，将来任何一张新表用了别的排序规则就会再次静默打断清理（和这次一样难发现）。
        显式统一之后，这条查询对表级排序规则的漂移免疫。

        🔴 统一到哪个值：**必须是 utf8mb4_unicode_ci，不能用 utf8mb4_0900_ai_ci**。
        生产 MySQL 服务器实际是 5.7.43 —— 注意 `mysql --version` 报的是客户端 8.0.46，会误导，
        真实版本必须 SELECT VERSION()。5.7 完全没有 0900 系排序规则，写 0900 会直接
        ER_UNKNOWN_COLLATION(1273) 把整条查询打挂 → 清理静默失效，比原 bug 更糟。
        实测分布：生产 29 张表 utf8mb4_general_ci + comic_projects utf8mb4_unicode_ci；
        本地 8.4.9 是 29 张 utf8mb4_0900_ai_ci + comic_projects utf8mb4_unicode_ci。
        utf8mb4_unicode_ci 在 5.7 与 8.x 都存在，且已在生产直接跑 UNION 验证通过。
        教训：本地库版本与生产不一致时「本地实测通过」不等于生产可用；涉及排序规则、
        函数或语法的 SQL 改动，必须确认目标 MySQL 版本支持。
        注：所有被选列都是 utf8mb4 字符集，统一到 utf8mb4_unicode_ci 安全，不涉及 DDL 与数据改写。 */
    const rows: Array<{ v: string | null }> = await this.dataSource.query(`
      SELECT url COLLATE utf8mb4_unicode_ci AS v FROM media_files WHERE url LIKE '%/static/%'
      UNION SELECT result_url COLLATE utf8mb4_unicode_ci FROM canvas_projects WHERE result_url LIKE '%/static/%'
      UNION SELECT nodes COLLATE utf8mb4_unicode_ci FROM canvas_projects WHERE nodes LIKE '%/static/%'
      UNION SELECT nodes COLLATE utf8mb4_unicode_ci FROM canvas_templates WHERE nodes LIKE '%/static/%'
      UNION SELECT result_url COLLATE utf8mb4_unicode_ci FROM viral_projects WHERE result_url LIKE '%/static/%'
      UNION SELECT scenes COLLATE utf8mb4_unicode_ci FROM viral_projects WHERE scenes LIKE '%/static/%'
      UNION SELECT media_refs COLLATE utf8mb4_unicode_ci FROM viral_projects WHERE media_refs LIKE '%/static/%'
      UNION SELECT reference_url COLLATE utf8mb4_unicode_ci FROM viral_templates WHERE reference_url LIKE '%/static/%'
      UNION SELECT reference_frames COLLATE utf8mb4_unicode_ci FROM viral_templates WHERE reference_frames LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM drama_episodes WHERE video_url LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM drama_segments WHERE video_url LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM drama_segment_candidates WHERE video_url LIKE '%/static/%'
      UNION SELECT image_url COLLATE utf8mb4_unicode_ci FROM drama_assets WHERE image_url LIKE '%/static/%'
      UNION SELECT image_url COLLATE utf8mb4_unicode_ci FROM global_assets WHERE image_url LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM global_assets WHERE video_url LIKE '%/static/%'
      UNION SELECT audio_url COLLATE utf8mb4_unicode_ci FROM global_assets WHERE audio_url LIKE '%/static/%'
      UNION SELECT result_url COLLATE utf8mb4_unicode_ci FROM editor_projects WHERE result_url LIKE '%/static/%'
      UNION SELECT timeline COLLATE utf8mb4_unicode_ci FROM editor_projects WHERE timeline LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM video_tasks WHERE video_url LIKE '%/static/%'
      UNION SELECT cover_url COLLATE utf8mb4_unicode_ci FROM video_tasks WHERE cover_url LIKE '%/static/%'
      UNION SELECT reference_image COLLATE utf8mb4_unicode_ci FROM video_tasks WHERE reference_image LIKE '%/static/%'
      UNION SELECT job_data COLLATE utf8mb4_unicode_ci FROM video_tasks WHERE job_data LIKE '%/static/%'
      UNION SELECT output_data COLLATE utf8mb4_unicode_ci FROM generation_tasks WHERE output_data LIKE '%/static/%'
      UNION SELECT input_data COLLATE utf8mb4_unicode_ci FROM generation_tasks WHERE input_data LIKE '%/static/%'
      UNION SELECT cover_url COLLATE utf8mb4_unicode_ci FROM generation_tasks WHERE cover_url LIKE '%/static/%'
      UNION SELECT video_url COLLATE utf8mb4_unicode_ci FROM showcase_works WHERE video_url LIKE '%/static/%'
      UNION SELECT cover_url COLLATE utf8mb4_unicode_ci FROM showcase_works WHERE cover_url LIKE '%/static/%'
      UNION SELECT cover_url COLLATE utf8mb4_unicode_ci FROM activities WHERE cover_url LIKE '%/static/%'
      UNION SELECT cover_url COLLATE utf8mb4_unicode_ci FROM feature_releases WHERE cover_url LIKE '%/static/%'
      UNION SELECT avatar_url COLLATE utf8mb4_unicode_ci FROM characters WHERE avatar_url LIKE '%/static/%'
      UNION SELECT reference_image_anime COLLATE utf8mb4_unicode_ci FROM characters WHERE reference_image_anime LIKE '%/static/%'
      UNION SELECT reference_image_realistic COLLATE utf8mb4_unicode_ci FROM characters WHERE reference_image_realistic LIKE '%/static/%'
      -- 漫画工作室产物：export_url 指向导出 zip，characters(JSON) 内含设定本 sheet_*.png。
      -- 不收集这两项会在启用 comic-* 目录清理后误删活跃项目的设定本/导出包。
      -- 这两列正是当初把整条查询打挂的元凶（comic_projects 表排序规则是 utf8mb4_unicode_ci）。
      UNION SELECT export_url COLLATE utf8mb4_unicode_ci FROM comic_projects WHERE export_url LIKE '%/static/%'
      UNION SELECT characters COLLATE utf8mb4_unicode_ci FROM comic_projects WHERE characters LIKE '%/static/%'
    `);
    for (const r of rows) {
      if (!r || !r.v) continue;
      // viral_frames_xxx/name.jpg → dir name + file name
      const dirMs = String(r.v).match(/\/(static\/)?(viral_frames_[^/\\"'\s\])]+)\//gi);
      if (dirMs) for (const m of dirMs) {
        const dir = m.replace(/^.*\/(static\/)?/, '').replace(/\/$/, '').toLowerCase();
        if (dir) dirs.add(dir);
      }
      const fileMs = String(r.v).match(/\/(?:static\/)?([^/\\"'\s\])]+\.(?:mp4|webm|mov|mkv|jpg|jpeg|png|webp|gif|mp3|m4a|wav|zip))/gi);
      if (fileMs) for (const m of fileMs) {
        const base = m.replace(/^.*\/(static\/)?/, '').toLowerCase();
        if (base) files.add(base);
      }
    }
    return { files, dirs };
  }
}
