import { IsString, MinLength, MaxLength, IsEmail, IsOptional } from 'class-validator';

export class RegisterDto {
  @IsString()
  @MinLength(3)
  @MaxLength(50)
  username: string;

  @IsEmail({}, { message: '邮箱格式不正确' })
  email: string;

  @IsString()
  @MinLength(6)
  @MaxLength(6)
  code: string;

  @IsString()
  @MinLength(6)
  password: string;

  @IsOptional()
  @IsString()
  phone?: string;

  /** 阶段2 邀请裂变：选填，邀请人的 invite_code；无效码被忽略，不阻断注册 */
  @IsOptional()
  @IsString()
  @MaxLength(16)
  invite_code?: string;
}
