import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 角色设定本「延迟计费」结算标记（2026-12-04）。
 *
 * 语义：设定本生图（source=comic_sheet）不再实时扣积分，用户可以无限次重生成、
 * 也可以把不满意的图删掉；进入「分格脚本」时按**当前保留且已完成**的图片张数
 * 一次性结算（见 ComicStudioService.settleSheetCredits）。
 *
 * sheet_settled_count 是幂等标记：只有「当前张数 > 已结算张数」时才补差扣费，
 * 因此重复点「生成分格脚本」不会重复扣钱。用户删图不回退该值。
 *
 * 本地 DB_SYNCHRONIZE=1 会自动加列；生产 DB_SYNCHRONIZE=0 靠本迁移。
 * MySQL 无 ADD COLUMN IF NOT EXISTS，只吞「字段已存在」，其余错误照常抛出。
 */
export class AddComicSheetSettlement1794140000000 implements MigrationInterface {
  name = 'AddComicSheetSettlement1794140000000';

  async up(qr: QueryRunner): Promise<void> {
    const columns = [
      'ADD COLUMN sheet_settled_count int NOT NULL DEFAULT 0',
      'ADD COLUMN sheet_settled_credits int NOT NULL DEFAULT 0',
    ];
    for (const col of columns) {
      try {
        await qr.query(`ALTER TABLE comic_projects ${col}`);
      } catch (err: any) {
        if (err?.code === 'ER_DUP_FIELDNAME') continue;
        throw err;
      }
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    for (const col of ['sheet_settled_count', 'sheet_settled_credits']) {
      try {
        await qr.query(`ALTER TABLE comic_projects DROP COLUMN ${col}`);
      } catch (err: any) {
        if (err?.code === 'ER_CANT_DROP_FIELD_OR_KEY') continue;
        throw err;
      }
    }
  }
}
