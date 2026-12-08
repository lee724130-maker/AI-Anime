import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 阶段3 3.4（2026-12-08）：generation_tasks 加 error_code 列。
 * 生产 DB_SYNCHRONIZE=0，必须走迁移。幂等吞 ER_DUP_FIELDNAME。
 */
export class AddGenerationTaskErrorCode1794160000001 implements MigrationInterface {
  name = 'AddGenerationTaskErrorCode1794160000001';

  async up(qr: QueryRunner): Promise<void> {
    try {
      await qr.query('ALTER TABLE generation_tasks ADD COLUMN error_code varchar(40) NULL AFTER error_msg');
    } catch (err: any) {
      if (err?.code === 'ER_DUP_FIELDNAME') return;
      throw err;
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    try {
      await qr.query('ALTER TABLE generation_tasks DROP COLUMN error_code');
    } catch (err: any) {
      if (err?.code === 'ER_CANT_DROP_FIELD_OR_KEY') return;
      throw err;
    }
  }
}
