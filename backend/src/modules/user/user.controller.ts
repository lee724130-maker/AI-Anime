import { Controller, Get, Post, UseGuards, Req } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { UserService } from './user.service';

@Controller('api/user')
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  getProfile(@Req() req) {
    return this.userService.getProfile(req.user.id);
  }

  @Post('dismiss-test-notice')
  @UseGuards(JwtAuthGuard)
  dismissTestNotice(@Req() req) {
    return this.userService.dismissTestNotice(req.user.id);
  }

  @Get('dashboard')
  @UseGuards(JwtAuthGuard)
  getDashboard(@Req() req) {
    return this.userService.getDashboard(req.user.id);
  }

  /** 阶段2：我的邀请码与邀请人数 */
  @Get('invite')
  @UseGuards(JwtAuthGuard)
  getInvite(@Req() req) {
    return this.userService.getInvite(req.user.id);
  }
}
