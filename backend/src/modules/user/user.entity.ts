import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
} from 'typeorm';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ unique: true })
  username: string;

  @Column({ unique: true, nullable: true })
  phone: string;

  @Column({ unique: true, nullable: true })
  email: string;

  @Column({ select: false })
  password: string;

  @Column({ default: 100 })
  credits: number;

  @Column({ default: 1 })
  status: number;

  @Column({ default: 'user' })
  role: string;

  // 生产新代码字段（未推送到 git），保留数据用
  @Column({ type: 'boolean', default: false })
  is_super_admin: boolean;

  @Column({ type: 'text', nullable: true })
  admin_permissions: string | null;

  @Column({ type: 'boolean', default: false })
  test_notice_dismissed: boolean;

  /** 阶段2 邀请裂变：本人邀请码（唯一，注册时生成）；invited_by = 邀请人 user.id */
  @Column({ name: 'invite_code', type: 'varchar', length: 16, nullable: true, unique: true })
  invite_code: string | null;

  @Column({ name: 'invited_by', type: 'int', nullable: true })
  invited_by: number | null;

  @CreateDateColumn()
  created_at: Date;
}
