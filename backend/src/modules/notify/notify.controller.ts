import { Controller, Post, Body, Headers, Req, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { NotifyService } from './notify.service';
import * as crypto from 'crypto';

/**
 * 阶段4 4.4：备份脚本的告警入口。
 *
 * 为什么用本地回环 + 共享密钥，而不是开放给公网：
 *   备份脚本在服务器本机跑，只需要把告警塞进项目既有 notify 通道（SMTP 告警）。
 *   不暴露给外网 = 不需要 JWT、不需要新账号体系，攻击面最小。
 *
 * 密钥在 backend/.env 的 BACKUP_ALERT_KEY（未配置时接口直接 404，完全不可用）。
 */
@Controller('api/internal')
export class NotifyController {
  constructor(private readonly notify: NotifyService) {}

  @Post('backup-alert')
  async backupAlert(
    @Req() req: any,
    @Headers('x-backup-key') key: string | undefined,
    @Body() body: { title?: string; detail?: string },
  ) {
    // 1) 只接受本机回环（脚本走 127.0.0.1）
    const ip = String(req.ip || req.socket?.remoteAddress || '');
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
    if (!loopback) throw new UnauthorizedException('仅限本机调用');

    // 2) 必须配置密钥；用定时安全比较防时序侧信道
    const expected = process.env.BACKUP_ALERT_KEY;
    if (!expected || !key) throw new UnauthorizedException('未授权');
    const a = crypto.createHash('sha256').update(String(key)).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    if (!crypto.timingSafeEqual(a, b)) throw new UnauthorizedException('未授权');

    if (!body?.title) throw new BadRequestException('缺少 title');
    void this.notify.alert(
      `backup:${String(body.title).slice(0, 40)}`,
      String(body.title).slice(0, 100),
      String(body.detail || '').slice(0, 1000),
    );
    return { ok: true };
  }
}
