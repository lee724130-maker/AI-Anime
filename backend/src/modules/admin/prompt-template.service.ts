import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PromptTemplate } from './prompt-template.entity';
import { PromptTemplateVersion } from './prompt-template-version.entity';

@Injectable()
export class PromptTemplateService {
  constructor(
    @InjectRepository(PromptTemplate)
    private readonly repo: Repository<PromptTemplate>,
    // Script/Drama/ComicStudio 模块也注册了本 service，但只 forFeature 了 PromptTemplate；
    // 这些模块只读模板、不改写，不需要版本快照 → 可选注入，缺 repo 时快照静默跳过。
    @Optional()
    @InjectRepository(PromptTemplateVersion)
    private readonly versionRepo?: Repository<PromptTemplateVersion>,
  ) {}

  async find(provider?: string, capability?: string) {
    const where: any = { status: 'active' };
    if (provider) where.provider = provider;
    if (capability) where.capability = capability;
    return this.repo.find({ where, order: { name: 'ASC' } });
  }

  async list(page = 1, limit = 50) {
    const [items, total] = await this.repo.findAndCount({
      order: { name: 'ASC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  async getById(id: number) {
    const tpl = await this.repo.findOne({ where: { id } });
    if (!tpl) throw new NotFoundException('提示词模板不存在');
    return tpl;
  }

  /** 存一份快照（只读历史）。action = update / delete / restore */
  private async snapshot(tpl: PromptTemplate, action: string): Promise<void> {
    if (!this.versionRepo) return; // 只读上下文中没有快照 repo
    try {
      await this.versionRepo.save(this.versionRepo.create({
        template_id: tpl.id,
        name: tpl.name,
        provider: tpl.provider,
        capability: tpl.capability,
        template: tpl.template,
        variables: tpl.variables,
        description: tpl.description,
        status: tpl.status,
        action,
        created_at: new Date(),
      }));
    } catch {
      // 快照失败不能阻断主流程（若迁移未跑表不存在，update 仍要能工作）
    }
  }

  async create(data: Partial<PromptTemplate>) {
    return this.repo.save(this.repo.create(data));
  }

  async update(id: number, data: Partial<PromptTemplate>) {
    const tpl = await this.getById(id);
    await this.snapshot(tpl, 'update'); // 改前留旧值
    Object.assign(tpl, data);
    return this.repo.save(tpl);
  }

  async delete(id: number) {
    const tpl = await this.getById(id);
    await this.snapshot(tpl, 'delete'); // 删前留快照
    return this.repo.remove(tpl);
  }

  /** 阶段3 3.1：某模板的版本历史（倒序） */
  async listVersions(templateId: number) {
    if (!this.versionRepo) return [];
    return this.versionRepo.find({
      where: { template_id: templateId },
      order: { created_at: 'DESC', id: 'DESC' },
    });
  }

  /**
   * 阶段3 3.1：回滚到指定快照。
   * 把快照内容写回主表；写回前先给当前状态再存一份快照，保证回滚本身也可再回滚。
   */
  async restore(templateId: number, versionId: number) {
    const tpl = await this.repo.findOne({ where: { id: templateId } });
    if (!tpl) throw new NotFoundException('提示词模板不存在');
    if (!this.versionRepo) throw new NotFoundException('当前上下文不支持版本回滚');
    const version = await this.versionRepo.findOne({ where: { id: versionId, template_id: templateId } });
    if (!version) throw new NotFoundException('版本快照不存在或不属于该模板');

    await this.snapshot(tpl, 'restore'); // 回滚前先留当前状态
    tpl.name = version.name;
    tpl.provider = version.provider;
    tpl.capability = version.capability;
    tpl.template = version.template;
    tpl.variables = version.variables;
    tpl.description = version.description;
    tpl.status = version.status;
    return this.repo.save(tpl);
  }
}
