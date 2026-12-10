import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { findFfmpeg } from './ffmpeg.util';
import { getOutputDir, resolveSafeStaticPath } from '../common/utils/safe-download.util';

const execFileAsync = promisify(execFile);

/** 列表缩略图最大边宽。360px 在 48–160px 的卡片里足够清晰，单张约 20–50KB。 */
export const THUMB_MAX_WIDTH = 360;

/** 把 output 目录里的绝对路径还原成 /static/... URL。
 *  Windows 下 path.relative 返回反斜杠，浏览器路径必须用正斜杠。 */
export function toStaticUrl(absPath: string): string | null {
  const outDir = getOutputDir();
  const full = path.resolve(absPath);
  if (!full.startsWith(outDir + path.sep)) return null;
  const rel = path.relative(outDir, full).split(path.sep).join('/');
  return `/static/${rel}`;
}

/** 由原图 /static/xxx.png 推出缩略图绝对路径 /output/xxx_thumb.jpg。
 *  非图片扩展名或路径不安全时返回 null。 */
export function thumbPathFor(staticUrl: string): string | null {
  const src = resolveSafeStaticPath(staticUrl);
  if (!src) return null;
  const ext = path.extname(src);
  if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(ext)) return null;
  if (/_thumb\.jpe?g$/i.test(src)) return null; // 不给缩略图再做缩略图
  return path.join(path.dirname(src), `${path.basename(src, ext)}_thumb.jpg`);
}

/**
 * 为生成图产出一枚小体积 JPEG 缩略图，返回可签名入站的 /static/... 路径。
 * 设计原则：
 *  - 绝不抛错拖垮生成任务：ffmpeg 不可用、源图缺失、磁盘异常都返回 null，前端回退原图。
 *  - 幂等：文件已存在且非空直接复用（回填脚本与实时生成可重复执行）。
 *  - 只落磁盘，不进内存/Redis；缩略图数量增长只占磁盘，不占 Node 常驻内存。
 */
export async function ensureImageThumb(staticUrl: string): Promise<string | null> {
  try {
    const src = resolveSafeStaticPath(staticUrl);
    const thumb = thumbPathFor(staticUrl);
    if (!src || !thumb || !fs.existsSync(src)) return null;
    if (fs.existsSync(thumb) && fs.statSync(thumb).size > 0) return toStaticUrl(thumb);

    await execFileAsync(findFfmpeg(), [
      '-y', '-v', 'quiet', '-i', src,
      '-vf', `scale=${THUMB_MAX_WIDTH}:-2`,
      '-q:v', '5', '-frames:v', '1', thumb,
    ], { timeout: 30000 });

    if (!fs.existsSync(thumb) || fs.statSync(thumb).size === 0) return null;
    return toStaticUrl(thumb);
  } catch {
    return null;
  }
}
