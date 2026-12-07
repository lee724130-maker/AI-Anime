import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 阶段2（2026-12-07）邀请裂变：users 加 invite_code（唯一）与 invited_by（邀请人 id）。
 *
 * 幂等：MySQL 无 ADD COLUMN IF NOT EXISTS，只吞「字段已存在 / 索引已存在」错误码，其余照抛。
 * 生产 DB_SYNCHRONIZE=0，靠本迁移加列；本地 synchronize=1 会自动加，迁移重跑应全 no-op。
 *
 * 语义：
 * - invite_code 是每个用户自己的邀请码，注册时生成，唯一。
 * - invited_by 记录邀请人 user.id，注册时一次性写入；一个用户只能被邀请一次（字段非空即已绑定）。
 * - 双方 +50 积分由 AuthService.register 内的幂等逻辑完成（invited_by 天然幂等）。
 */
export class AddUserInvite1794150000000 implements MigrationInterface {
  name = 'AddUserInvite1794150000000';

  async up(qr: QueryRunner): Promise<void> {
    const alters = [
      'ALTER TABLE users ADD COLUMN invite_code varchar(16) NULL',
      'ALTER TABLE users ADD COLUMN invited_by int NULL',
      'ALTER TABLE users ADD UNIQUE INDEX IDX_users_invite_code (invite_code)',
      'ALTER TABLE users ADD INDEX IDX_users_invited_by (invited_by)',
    ];
    for (const sql of alters) {
      try {
        await qr.query(sql);
      } catch (err: any) {
        if (err?.code === 'ER_DUP_FIELDNAME' || err?.code === 'ER_DUP_KEYNAME') continue;
        throw err;
      }
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    const alters = [
      'ALTER TABLE users DROP INDEX IDX_users_invited_by',
      'ALTER TABLE users DROP INDEX IDX_users_invite_code',
      'ALTER TABLE users DROP COLUMN invited_by',
      'ALTER TABLE users DROP COLUMN invite_code',
    ];
    for (const sql of alters) {
      try {
        await qr.query(sql);
      } catch (err: any) {
        if (err?.code === 'ER_CANT_DROP_FIELD_OR_KEY' || err?.code === 'ER_KEY_COLUMN_DOES_NOT_EXIST') continue;
        throw err;
      }
    }
  }
}
