import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 阶段3 3.1（2026-12-08）：提示词模板版本快照表。
 * 生产 DB_SYNCHRONIZE=0，新表必须走本迁移。幂等吞 ER_TABLE_EXISTS_ERROR。
 */
export class AddPromptTemplateVersions1794160000000 implements MigrationInterface {
  name = 'AddPromptTemplateVersions1794160000000';

  async up(qr: QueryRunner): Promise<void> {
    try {
      await qr.query(`
        CREATE TABLE IF NOT EXISTS prompt_template_versions (
          id int NOT NULL AUTO_INCREMENT,
          template_id int NOT NULL,
          name varchar(50) NOT NULL,
          provider varchar(50) NULL,
          capability varchar(20) NULL,
          template text NOT NULL,
          variables text NULL,
          description text NULL,
          status varchar(20) NULL,
          action varchar(20) NOT NULL DEFAULT 'update',
          created_at datetime NOT NULL,
          PRIMARY KEY (id),
          KEY IDX_prompt_ver_template (template_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    } catch (err: any) {
      if (err?.code === 'ER_TABLE_EXISTS_ERROR') return;
      throw err;
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query('DROP TABLE IF EXISTS prompt_template_versions');
  }
}
