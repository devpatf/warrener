import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Length, MaxLength, MinLength } from 'class-validator';

export class SetupDto {
  @IsEmail() email: string;
  @IsString() @Length(1, 100) displayName: string;
  @IsString() @MinLength(10) @MaxLength(200) password: string;
}

export class LoginDto {
  @IsString() @MaxLength(320) email: string;
  @IsString() @MaxLength(200) password: string;
  @IsOptional() @IsString() @MaxLength(10) totp?: string;
}

export class UpdateMeDto {
  @IsOptional() @IsString() @Length(1, 100) displayName?: string;
  @IsOptional() @IsIn(['en', 'de']) locale?: 'en' | 'de';
  @IsOptional() @IsString() @MinLength(10) @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(200) currentPassword?: string;
}

export class TotpCodeDto {
  @IsString() @Length(6, 6) code: string;
}

export class ApproveDto {
  @IsBoolean() approve: boolean;
}
