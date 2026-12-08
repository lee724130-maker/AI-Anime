import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * 阶段3 3.1：提示词模板版本快照。
 *
 * 每次 update/delete 前把当时的完整模板存一份，管理员可回滚，避免「改错提示词后无法还原」。
 * 快照是只读历史（无更新接口），回滚 = 把某版本内容写回主表（写回时又会生成一条新快照）。
 */
@Index('IDX_prompt_ver_template', ['template_id', 'created_at'])
@Entity('prompt_template_versions')
export class PromptTemplateVersion {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: 'template_id' })
  template_id: number;

  @Column({ length: 50 })
  name: string;

  @Column({ length: 50, nullable: true })
  provider: string;

  @Column({ length: 20, nullable: true })
  capability: string;

  @Column({ type: 'text' })
  template: string;

  @Column({ type: 'text', nullable: true })
  variables: string;

  @Column({ type: 'text', nullable: true })
  description: string;

  @Column({ length: 20, nullable: true })
  status: string;

  /** 该快照由什么操作产生：update / delete / restore */
  @Column({ length: 20, default: 'update' })
  action: string;

  @Column({ name: 'created_at', type: 'datetime' })
  created_at: Date;
}
