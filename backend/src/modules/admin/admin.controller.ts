import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Body,
  Query,
  Param,
  Req,
  UseGuards,
  ForbiddenException,
  ParseIntPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AdminService } from './admin.service';
import { AdminNotificationService } from './admin-notification.service';
import { ModelConfigService } from './model-config.service';
import { PromptTemplateService } from './prompt-template.service';
import { ShowcaseAdminService } from './showcase-admin.service';
import { ActivityAdminService } from './activity-admin.service';
import { ReleaseAdminService } from './release-admin.service';

@Controller('api/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly notificationService: AdminNotificationService,
    private readonly modelConfigService: ModelConfigService,
    private readonly promptTemplateService: PromptTemplateService,
    private readonly showcaseAdminService: ShowcaseAdminService,
    private readonly activityAdminService: ActivityAdminService,
    private readonly releaseAdminService: ReleaseAdminService,
  ) {}

  // ── Public Site Config ──
  @Get('site/config')
  @Public()
  getPublicSiteConfig() { return this.adminService.getPublicSiteConfig(); }

  // ── API Keys ──
  @Get('api-keys')
  @Roles('admin')
  getApiKeys() { return this.adminService.getApiKeys(); }

  @Put('api-keys')
  @Roles('admin')
  async updateApiKeys(@Body() body: Record<string, string>, @Req() req) {
    return this.adminService.updateApiKeys(body, req.user.id);
  }

  // ── Dashboard ──
  @Get('dashboard')
  @Roles('admin')
  getDashboard() { return this.adminService.getDashboardStats(); }

  @Get('dashboard/trend')
  @Roles('admin')
  getDashboardTrend() { return this.adminService.getDashboardTrend(); }

  // ── Generation Logs ──
  @Get('generation-logs')
  @Roles('admin')
  getGenerationLogs(
    @Query('page') page: number,
    @Query('limit') limit: number,
    @Query('status') status: string,
    @Query('keyword') keyword: string,
  ) { return this.adminService.getGenerationLogs(page || 1, limit || 20, status, keyword); }

  // ── User Management ──
  @Get('users')
  @Roles('admin')
  getUsers(@Query('page') page: number, @Query('limit') limit: number, @Query('keyword') keyword: string) {
    return this.adminService.getUsers(page || 1, limit || 20, keyword);
  }

  @Put('users/:id/ban')
  @Roles('admin')
  async toggleBan(@Param('id', ParseIntPipe) id: number, @Body() body: { banned: boolean }, @Req() req) {
    const isSuperAdmin = req.user.is_super_admin === true;
    const result = await this.adminService.toggleBan(id, body.banned, req.user.id, isSuperAdmin);
    return result;
  }

  @Post('users/:id/recharge')
  @Roles('admin')
  async recharge(@Param('id', ParseIntPipe) id: number, @Body() body: { amount: number }, @Req() req) {
    const isSuperAdmin = req.user.is_super_admin === true;
    const adminPermissions = req.user.admin_permissions;
    const result = await this.adminService.recharge(id, body.amount, req.user.id, isSuperAdmin, adminPermissions);
    return result;
  }

  @Post('users/:id/deduct')
  @Roles('admin')
  async deductCredits(@Param('id', ParseIntPipe) id: number, @Body() body: { amount: number }, @Req() req) {
    const isSuperAdmin = req.user.is_super_admin === true;
    const adminPermissions = req.user.admin_permissions;
    const result = await this.adminService.deductCredits(id, body.amount, req.user.id, isSuperAdmin, adminPermissions);
    return result;
  }

  @Delete('users/:id')
  @Roles('admin')
  async deleteUser(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const isSuperAdmin = req.user.is_super_admin === true;
    const result = await this.adminService.deleteUser(id, req.user.id, isSuperAdmin);
    await this.adminService.log(req.user.id, '删除用户', `用户ID: ${id}`, 'user', id);
    return result;
  }

  // ── System Config ──
  @Get('system/config')
  @Roles('admin')
  getSystemConfig() { return this.adminService.getSystemConfig(); }

  @Put('system/config')
  @Roles('admin')
  async updateSystemConfig(@Body() body: Record<string, string>, @Req() req) {
    return this.adminService.updateSystemConfig(body, req.user.id);
  }

  // ── Admin Notifications ──
  @Get('notifications')
  @Roles('admin')
  getNotifications(@Query('page') page: number, @Query('limit') limit: number) {
    return this.notificationService.list(page || 1, limit || 20);
  }

  @Get('notifications/unread')
  @Roles('admin')
  getUnreadCount() {
    return this.notificationService.unreadCount();
  }

  @Put('notifications/:id/read')
  @Roles('admin')
  markRead(@Param('id', ParseIntPipe) id: number) {
    return this.notificationService.markRead(id);
  }

  @Put('notifications/read-all')
  @Roles('admin')
  markAllRead() {
    return this.notificationService.markAllRead();
  }

  // ── Model Configs ──
  // capability 分支供普通用户 Video 页选择模型（公开只读）；无参全量列表仅管理员。
  // M10：capability 白名单校验（防任意值进查询/异常路径）；model_configs 无 key 列，
  // 返回字段为模型元数据（model_id/provider/priority/分辨率档位等），无密钥信息面。
  private static readonly MODEL_CAPABILITIES = new Set(['image', 'video', 'audio']);
  @Get('models')
  getModels(@Req() req: any, @Query('capability') capability: string) {
    if (capability) {
      if (!AdminController.MODEL_CAPABILITIES.has(capability)) {
        throw new ForbiddenException('capability 仅支持 image/video/audio');
      }
      return this.modelConfigService.findActive(capability);
    }
    if (!req.user || req.user.role !== 'admin') throw new ForbiddenException('无权限访问');
    return this.modelConfigService.list(1, 100);
  }

  @Get('models/:id')
  @Roles('admin')
  getModel(@Param('id', ParseIntPipe) id: number) {
    return this.modelConfigService.getById(id);
  }

  @Post('models')
  @Roles('admin')
  async createModel(@Body() body: Partial<import('./model-config.entity').ModelConfig>, @Req() req) {
    const result = await this.modelConfigService.create(body);
    await this.adminService.log(req.user.id, '创建模型', `模型: ${body.model_id || '-'}, provider: ${body.provider || '-'}, capability: ${body.capability || '-'}`, 'model', result.id);
    return result;
  }

  @Put('models/:id')
  @Roles('admin')
  async updateModel(@Param('id', ParseIntPipe) id: number, @Body() body: Partial<import('./model-config.entity').ModelConfig>, @Req() req) {
    const result = await this.modelConfigService.update(id, body);
    await this.adminService.log(req.user.id, '更新模型', `模型ID: ${id}, 变更: ${Object.keys(body).join(', ') || '无'}`, 'model', id);
    return result;
  }

  @Delete('models/:id')
  @Roles('admin')
  async deleteModel(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const result = await this.modelConfigService.delete(id);
    await this.adminService.log(req.user.id, '删除模型', `模型ID: ${id}`, 'model', id);
    return result;
  }

  // ── Prompt Templates (公开查询 + admin CRUD) ──
  // 提示词模板含内部生成指令，仅管理员可读
  @Get('prompt-templates')
  @Roles('admin')
  getPromptTemplates(@Query('provider') provider: string, @Query('capability') capability: string) {
    return this.promptTemplateService.find(provider, capability);
  }

  // 阶段3 3.1：版本历史与回滚（放在 :id 之前，避免被路由参数吞掉）
  @Get('prompt-templates/:id/versions')
  @Roles('admin')
  getPromptTemplateVersions(@Param('id', ParseIntPipe) id: number) {
    return this.promptTemplateService.listVersions(id);
  }

  @Post('prompt-templates/:id/restore/:versionId')
  @Roles('admin')
  async restorePromptTemplate(
    @Param('id', ParseIntPipe) id: number,
    @Param('versionId', ParseIntPipe) versionId: number,
    @Req() req,
  ) {
    const result = await this.promptTemplateService.restore(id, versionId);
    await this.adminService.log(req.user.id, '回滚提示词模板', `模板ID: ${id}, 版本: ${versionId}`, 'prompt_template', id);
    return result;
  }

  @Get('prompt-templates/:id')
  @Roles('admin')
  getPromptTemplate(@Param('id', ParseIntPipe) id: number) {
    return this.promptTemplateService.getById(id);
  }

  @Post('prompt-templates')
  @Roles('admin')
  async createPromptTemplate(@Body() body: Partial<import('./prompt-template.entity').PromptTemplate>, @Req() req) {
    const result = await this.promptTemplateService.create(body);
    await this.adminService.log(req.user.id, '创建提示词模板', `模板: ${body.name || '-'}, capability: ${body.capability || '-'}`, 'prompt_template', result.id);
    return result;
  }

  @Put('prompt-templates/:id')
  @Roles('admin')
  async updatePromptTemplate(@Param('id', ParseIntPipe) id: number, @Body() body: Partial<import('./prompt-template.entity').PromptTemplate>, @Req() req) {
    const result = await this.promptTemplateService.update(id, body);
    await this.adminService.log(req.user.id, '更新提示词模板', `模板ID: ${id}, 变更: ${Object.keys(body).join(', ') || '无'}`, 'prompt_template', id);
    return result;
  }

  @Delete('prompt-templates/:id')
  @Roles('admin')
  async deletePromptTemplate(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const result = await this.promptTemplateService.delete(id);
    await this.adminService.log(req.user.id, '删除提示词模板', `模板ID: ${id}`, 'prompt_template', id);
    return result;
  }

  // ── Showcase Works（作品展管理：管理员更换/删除/新增展示作品） ──
  @Get('showcase')
  @Roles('admin')
  getShowcaseWorks() {
    return this.showcaseAdminService.list();
  }

  @Post('showcase')
  @Roles('admin')
  async createShowcaseWork(@Body() body: any, @Req() req) {
    const result = await this.showcaseAdminService.create(body);
    await this.adminService.log(req.user.id, '新增作品展作品', `标题: ${result.title}, 分类: ${result.category}`, 'showcase', result.id);
    return result;
  }

  @Put('showcase/:id')
  @Roles('admin')
  async updateShowcaseWork(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Req() req) {
    const result = await this.showcaseAdminService.update(id, body);
    await this.adminService.log(req.user.id, '更新作品展作品', `ID: ${id}, 变更: ${Object.keys(body || {}).join(', ') || '无'}`, 'showcase', id);
    return result;
  }

  @Delete('showcase/:id')
  @Roles('admin')
  async deleteShowcaseWork(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const result = await this.showcaseAdminService.delete(id);
    await this.adminService.log(req.user.id, '删除作品展作品', `ID: ${id}`, 'showcase', id);
    return result;
  }

  @Post('showcase/cover-from-video')
  @Roles('admin')
  async extractShowcaseCover(@Body() body: { video_url?: string }, @Req() req) {
    const result = await this.showcaseAdminService.coverFromVideo(body?.video_url);
    await this.adminService.log(req.user.id, '作品展视频抽帧', `视频: ${body?.video_url || '-'} → ${result.cover_url}`, 'showcase', 0);
    return result;
  }

  // ── Activities（活动栏管理：dashboard 中部限时活动） ──
  @Get('activities')
  @Roles('admin')
  getActivities() {
    return this.activityAdminService.list();
  }

  @Post('activities')
  @Roles('admin')
  async createActivity(@Body() body: any, @Req() req) {
    const result = await this.activityAdminService.create(body);
    await this.adminService.log(req.user.id, '新增活动', `标题: ${result.title}, 玩法: ${result.gameplay || '无'}`, 'activity', result.id);
    return result;
  }

  @Put('activities/:id')
  @Roles('admin')
  async updateActivity(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Req() req) {
    const result = await this.activityAdminService.update(id, body);
    await this.adminService.log(req.user.id, '更新活动', `ID: ${id}, 变更: ${Object.keys(body || {}).join(', ') || '无'}`, 'activity', id);
    return result;
  }

  @Delete('activities/:id')
  @Roles('admin')
  async deleteActivity(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const result = await this.activityAdminService.delete(id);
    await this.adminService.log(req.user.id, '删除活动', `ID: ${id}`, 'activity', id);
    return result;
  }

  // ── Feature Releases（新功能上新管理） ──
  @Get('releases')
  @Roles('admin')
  getReleases() {
    return this.releaseAdminService.list();
  }

  @Post('releases')
  @Roles('admin')
  async createRelease(@Body() body: any, @Req() req) {
    const result = await this.releaseAdminService.create(body);
    await this.adminService.log(req.user.id, '新增上新', `标题: ${result.title}, 标签: ${result.tag}`, 'release', result.id);
    return result;
  }

  @Put('releases/:id')
  @Roles('admin')
  async updateRelease(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Req() req) {
    const result = await this.releaseAdminService.update(id, body);
    await this.adminService.log(req.user.id, '更新上新', `ID: ${id}, 变更: ${Object.keys(body || {}).join(', ') || '无'}`, 'release', id);
    return result;
  }

  @Delete('releases/:id')
  @Roles('admin')
  async deleteRelease(@Param('id', ParseIntPipe) id: number, @Req() req) {
    const result = await this.releaseAdminService.delete(id);
    await this.adminService.log(req.user.id, '删除上新', `ID: ${id}`, 'release', id);
    return result;
  }

  // ── Admin Operation Logs ──
  @Get('logs')
  @Roles('admin')
  getAdminLogs(@Query('page') page: number, @Query('limit') limit: number) {
    return this.adminService.getAdminLogs(page || 1, limit || 20);
  }

  // ── Payment Records ──
  @Get('payments')
  @Roles('admin')
  getPaymentRecords(@Query('page') page: number, @Query('limit') limit: number, @Query('status') status: string) {
    return this.adminService.getPaymentRecords(page || 1, limit || 20, status);
  }

  // ── User Role & Admin Permissions ──
  @Put('users/:id/role')
  @Roles('admin')
  async changeUserRole(@Param('id', ParseIntPipe) id: number, @Body() body: { role: string }, @Req() req) {
    const result = await this.adminService.changeUserRole(id, body.role, req.user.id, req.user.is_super_admin === true);
    await this.adminService.log(req.user.id, '修改用户角色', `用户ID: ${id}, 目标角色: ${body.role}`, 'user', id);
    return result;
  }

  @Put('users/:id/permissions')
  @Roles('admin')
  async updateAdminPermissions(@Param('id', ParseIntPipe) id: number, @Body() body: { permissions?: string[] }, @Req() req) {
    const result = await this.adminService.updateAdminPermissions(id, body.permissions, req.user.id, req.user.is_super_admin === true);
    await this.adminService.log(req.user.id, '更新管理员权限', `用户ID: ${id}, 权限: ${body.permissions?.join(',') || '无'}`, 'user', id);
    return result;
  }

  // ── Server Management ──
  @Post('server/restart')
  @Roles('admin')
  async restartServer(@Req() req) {
    const result = await this.adminService.restartServer(req.user.is_super_admin === true);
    await this.adminService.log(req.user.id, '重启服务器', 'PM2 restart ai-anime-backend', 'server');
    return result;
  }

  @Get('server/logs')
  @Roles('admin')
  getServerLogs(@Query('lines') lines: number, @Req() req) {
    return this.adminService.getServerLogs(lines || 100, req.user.is_super_admin === true);
  }

  @Get('server/status')
  @Roles('admin')
  getServerStatus(@Req() req) {
    return this.adminService.getServerStatus(req.user.is_super_admin === true);
  }

  @Post('server/cleanup')
  @Roles('admin')
  async cleanupServer(@Body() body: { type: string }, @Req() req) {
    const result = await this.adminService.cleanupServer(body.type, req.user.is_super_admin === true);
    await this.adminService.log(req.user.id, '清理服务器文件', `类型: ${body.type}, 清理: ${result.cleaned || 0} 个文件`, 'server');
    return result;
  }

  // ── Database Console ──
  @Post('db/query')
  @Roles('admin')
  async executeQuery(@Body() body: { sql: string }, @Req() req) {
    const result = await this.adminService.executeQuery(body.sql, req.user.is_super_admin === true);
    const masked = body.sql.replace(/password\s*=\s*'[^']*'/gi, "password='***'").substring(0, 200);
    await this.adminService.log(req.user.id, '执行数据库查询', `SQL: ${masked}, 返回: ${result.count} 行`, 'database');
    return result;
  }

  @Get('db/tables')
  @Roles('admin')
  getDbTables(@Req() req) {
    return this.adminService.getDbTables(req.user.is_super_admin === true);
  }

  // ── Current Admin Info ──
  @Get('whoami')
  @Roles('admin')
  getMyInfo(@Req() req) {
    return {
      id: req.user.id,
      username: req.user.username,
      role: req.user.role,
      is_super_admin: req.user.is_super_admin === true,
      admin_permissions: req.user.admin_permissions || null,
    };
  }
}
