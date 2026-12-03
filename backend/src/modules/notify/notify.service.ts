import { Injectable, Logger } from '@nestjs/common';
import { Interval, Timeout } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as nodemailer from 'nodemailer';
import * as os from 'os';
import { DistributedLockService } from '../../common/services/distributed-lock.service';

const execFileAsync = promisify(execFile);

/**
 * 站内运维告警。
 *
 * 为什么要有它：这个项目踩过好几类「故障已经发生、但没有任何人知道」的坑 ——
 *   · LLM 免费额度耗尽，日志里堆了 16 条告警，用户侧只是「生成失败」；
 *   · CleanupService 因为一个 collation 不兼容静默停摆了数周（2026-11-30 才发现），
 *     期间它保护的文件全靠"报错即中止"这个意外副作用；
 *   · Agnes 账号未实名认证导致 429，只有 warn 日志；
 *   · 生产库里引用了已被删除的 viral_frames_* 路径，用户看到的是裂图。
 * 这些都不是加个 Zapier 能解决的（后端只有 JWT 鉴权、没有 API Key/PAT、没有 webhook
 * 体系，接第三方自动化平台等于从零造鉴权）。复用已有的 SMTP 通道做站内告警，
 * 是成本最低、依赖最少的那条路。
 *
 * 三条硬规矩（都是被上面的坑教出来的）：
 *   1. alert() 绝不抛异常。告警链路本身出错时，绝不能把一个软失败变成业务硬失败。
 *   2. 同 key 节流 + 抑制计数。额度耗尽这类故障会在每次请求里复发，不限流就是发邮件轰炸。
 *   3. 发送串行化。故障风暴时同时开几十条 SMTP 连接只会让邮件服务把我们也拒了。
 */

const DEFAULT_THROTTLE_MIN = 15;
const DISK_INTERVAL_MS = 30 * 60 * 1000;      // 磁盘水位半小时一次足够
const DISK_LOCK_TTL_SEC = 25 * 60;
const DEFAULT_DISK_PCT = 85;
const SMTP_TIMEOUT_MS = 15_000;

type ThrottleEntry = { at: number; suppressed: number };

@Injectable()
export class NotifyService {
  private readonly logger = new Logger(NotifyService.name);
  private readonly throttle = new Map<string, ThrottleEntry>();
  /** 串行队列：每次发送挂在上一条之后 */
  private chain: Promise<void> = Promise.resolve();
  private warnedNoRecipient = false;
  private warnedNoSmtp = false;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly lock: DistributedLockService,
  ) {}

  /**
   * 发一条告警。fire-and-forget：调用方不需要 await，也不该被它影响。
   * @param key   节流键，同类故障用同一个键（如 'llm-quota'、'cleanup-abort'）
   * @param title 邮件主题，短
   * @param detail 正文，可多行
   */
  async alert(key: string, title: string, detail = '', throttleMin = DEFAULT_THROTTLE_MIN): Promise<void> {
    try {
      const now = Date.now();
      const prev = this.throttle.get(key);
      if (prev && now - prev.at < throttleMin * 60_000) {
        prev.suppressed += 1;
        return;
      }
      const suppressed = prev ? prev.suppressed : 0;
      // 先占位再发送：发送失败也不会在几秒内重试轰炸
      this.throttle.set(key, { at: now, suppressed: 0 });

      const to = await this.getRecipient();
      if (!to) {
        if (!this.warnedNoRecipient) {
          this.warnedNoRecipient = true;
          this.logger.warn(`告警未配置收件人（system_configs.notify_alert_email 或 NOTIFY_ALERT_EMAIL），${title}`);
        }
        return;
      }
      if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
        if (!this.warnedNoSmtp) {
          this.warnedNoSmtp = true;
          this.logger.warn(`SMTP 未配置（SMTP_USER/SMTP_PASS），站内告警不可用。首条：${title}`);
        }
        return;
      }

      const subject = `[AI-Anime 告警] ${title}`;
      // 2026-12-03 第一封真实告警发到用户邮箱后暴露的四个可读性问题，在这里修掉：
      //   1) 原来只给 ISO UTC（08:34:00Z），而服务器与运维都在 +08:00，看着要心算；
      //   2) 原来读 process.env.HOSTNAME，pm2 起的进程里没这个变量，恒为 unknown；
      //      改用 os.hostname()，它是从内核拿的，不依赖环境变量。
      const stamp = new Date();
      const lines = [
        `时间：${stamp.toISOString()}（本地 ${stamp.toLocaleString('zh-CN', { hour12: false })}）`,
        `主机：${os.hostname() || 'unknown'}`,
        `键：${key}`,
      ];
      if (suppressed > 0) lines.push(`（同类告警在节流窗口内已被抑制 ${suppressed} 次）`);
      if (detail) lines.push('', detail);
      const text = lines.join('\n');

      this.enqueue(() => this.sendMail(to, subject, text));
    } catch (err: any) {
      // 走到这里说明编排本身出了问题（例如 system_configs 查询炸了）。
      // 只记日志，绝不把异常抛回业务链路。
      this.logger.warn(`告警编排失败（已忽略，不影响业务）: ${err?.message}`);
    }
  }

  private enqueue(fn: () => Promise<void>) {
    this.chain = this.chain.then(fn).catch((err) => {
      this.logger.warn(`告警发送失败: ${err?.message}`);
    });
  }

  private async sendMail(to: string, subject: string, text: string) {
    const host = process.env.SMTP_HOST || 'smtp.qq.com';
    const port = Number(process.env.SMTP_PORT || 465);
    const user = process.env.SMTP_USER!;
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass: process.env.SMTP_PASS },
      connectionTimeout: SMTP_TIMEOUT_MS,
      greetingTimeout: SMTP_TIMEOUT_MS,
      socketTimeout: SMTP_TIMEOUT_MS,
    });
    await transporter.sendMail({ from: `"AI-Anime 运维" <${user}>`, to, subject, text });
    this.logger.log(`告警已发送：${subject}`);
  }

  /** 收件人优先读 system_configs，改起来不用重新部署；没有再退到环境变量 */
  private async getRecipient(): Promise<string | null> {
    try {
      const rows = await this.dataSource.query(
        'SELECT config_value FROM system_configs WHERE config_key = ? LIMIT 1',
        ['notify_alert_email'],
      );
      const v = rows?.[0]?.config_value;
      if (v && String(v).trim()) return String(v).trim();
    } catch {
      // 查库失败时退回环境变量，不要因为配置读不到就彻底不发
    }
    const env = process.env.NOTIFY_ALERT_EMAIL;
    return env && env.trim() ? env.trim() : null;
  }

  private async getConfigInt(key: string, def: number): Promise<number> {
    try {
      const rows = await this.dataSource.query(
        'SELECT config_value FROM system_configs WHERE config_key = ? LIMIT 1',
        [key],
      );
      const n = Number(rows?.[0]?.config_value);
      return Number.isFinite(n) && n > 0 ? n : def;
    } catch {
      return def;
    }
  }

  // ── 磁盘水位 ────────────────────────────────────────────────────────────
  // 沿用 CleanupService 的节奏与分布式锁：多实例下只有一个真的跑。

  @Timeout(60_000)
  async initialDiskCheck() {
    await this.diskTick('startup');
  }

  @Interval(DISK_INTERVAL_MS)
  async scheduledDiskCheck() {
    await this.diskTick('interval');
  }

  private async diskTick(reason: 'startup' | 'interval') {
    try {
      await this.lock.runExclusive('disk-watermark', DISK_LOCK_TTL_SEC, () => this.checkDisk());
    } catch (err: any) {
      this.logger.warn(`[notify] 磁盘水位检查 ${reason} 失败（已忽略）: ${err?.message}`);
    }
  }

  private async checkDisk() {
    // 本地开发机是 Windows，没有 df；磁盘水位本来就是生产 Linux 的事
    if (process.platform === 'win32') return;
    let stdout = '';
    try {
      const r = await execFileAsync('df', ['-P', process.cwd()], { timeout: 5000 });
      stdout = r.stdout;
    } catch (err: any) {
      this.logger.warn(`[notify] df 执行失败: ${err?.message}`);
      return;
    }
    const lines = stdout.trim().split('\n');
    if (lines.length < 2) return;
    const cols = lines[1].trim().split(/\s+/);
    const pctRaw = (cols[4] || '').replace('%', '');
    const pct = Number(pctRaw);
    if (!Number.isFinite(pct)) return;
    const threshold = await this.getConfigInt('notify_alert_disk_pct', DEFAULT_DISK_PCT);
    if (pct < threshold) return;
    // df -P 的输出单位是 1024 块，直接贴数字（如「已用：21712412」）要人自己除以
    // 1024² 才知道多大，第一封真实告警就是这么发的，读的人根本判断不了严重性。
    // 这里统一换算成 GiB，并把总容量与已用率也带上。
    const gib = (raw: string) => {
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? `${(n / 1048576).toFixed(1)} GiB` : `${raw} KB`;
    };
    await this.alert(
      'disk-usage',
      `磁盘使用率 ${pct}% 超过阈值 ${threshold}%`,
      `挂载点：${cols[5] || 'unknown'}\n` +
      `已用率：${pct}%（阈值 ${threshold}%）\n` +
      `总容量：${gib(cols[1])}\n` +
      `已用：${gib(cols[2])}\n` +
      `可用：${gib(cols[3])}\n` +
      `工作目录：${process.cwd()}\n` +
      `清理建议：/home/www/ai-anime/rollback/ 与 backend/output/ 是主要占用`,
      60,
    );
  }
}
