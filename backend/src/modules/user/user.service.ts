import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from './user.entity';
import { Script } from '../script/script.entity';
import { Character } from '../character/character.entity';
import { VideoTask } from '../video/video.entity';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(Script)
    private readonly scriptRepo: Repository<Script>,
    @InjectRepository(Character)
    private readonly characterRepo: Repository<Character>,
    @InjectRepository(VideoTask)
    private readonly videoRepo: Repository<VideoTask>,
  ) {}

  async getProfile(userId: number) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('用户不存在');
    return user;
  }

  /** 阶段2 邀请裂变：我的邀请码 + 已邀请人数（只统计通过本码注册的用户） */
  async getInvite(userId: number) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('用户不存在');
    const invitedCount = await this.userRepo.count({ where: { invited_by: userId } });
    return {
      invite_code: user.invite_code,
      invited_count: invitedCount,
      reward: 50,
      share_url: user.invite_code ? `/register?invite=${user.invite_code}` : null,
    };
  }

  async dismissTestNotice(userId: number) {
    const result = await this.userRepo.update(userId, { test_notice_dismissed: true });
    if (!result.affected) throw new NotFoundException('用户不存在');
    return { ok: true };
  }

  async getDashboard(userId: number) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('用户不存在');

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const [scriptCount, characterCount, totalVideos, todayCalls, recentTasks] = await Promise.all([
      this.scriptRepo.count({ where: { user_id: userId } }),
      this.characterRepo.count({ where: { user_id: userId } }),
      this.videoRepo.count({ where: { user_id: userId } }),
      this.videoRepo.count({ where: { user_id: userId, created_at: todayStart } }),
      this.videoRepo.find({
        where: { user_id: userId },
        order: { created_at: 'DESC' },
        take: 10,
      }),
    ]);

    return {
      credits: user.credits,
      scriptCount,
      characterCount,
      videoCount: totalVideos,
      todayCalls,
      recentTasks: recentTasks.map((t) => ({
        id: t.id,
        status: t.status,
        progress: t.progress,
        resolution: t.resolution,
        duration: t.duration,
        prompt: t.prompt,
        video_url: t.video_url,
        error_msg: t.error_msg,
        created_at: t.created_at,
      })),
    };
  }
}
