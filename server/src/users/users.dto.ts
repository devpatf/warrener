import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PageQuery } from '../common/pagination';

export class UserQuery extends PageQuery {
  @IsOptional() @IsString() search?: string;
  @IsOptional() @IsIn(['active', 'pending', 'disabled']) status?: 'active' | 'pending' | 'disabled';
}

export class CreateUserDto {
  @IsEmail() email: string;
  @IsString() @Length(1, 100) displayName: string;
  @IsIn(['admin', 'member']) role: 'admin' | 'member';
  @IsOptional() @IsString() @MinLength(10) @MaxLength(200) password?: string;
}

export class UpdateUserDto {
  @IsOptional() @IsString() @Length(1, 100) displayName?: string;
  @IsOptional() @IsIn(['admin', 'member']) role?: 'admin' | 'member';
  @IsOptional() @IsIn(['active', 'pending', 'disabled']) status?: 'active' | 'pending' | 'disabled';
  @IsOptional() @IsString() @MinLength(10) @MaxLength(200) password?: string;
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) groupIds?: string[];
}

export class CreateGroupDto {
  @IsString() @Length(1, 100) name: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}

export class UpdateGroupDto {
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}

export class GroupMembersDto {
  @IsArray() @ArrayMaxSize(10000) @IsUUID('all', { each: true }) userIds: string[];
}

export class CreateOidcProviderDto {
  @IsString() @Length(1, 100) name: string;
  @Matches(/^[a-z0-9][a-z0-9-]{0,62}$/) slug: string;
  @IsUrl({ require_tld: false, protocols: ['http', 'https'] }) issuer: string;
  @IsString() @Length(1, 300) clientId: string;
  @IsOptional() @IsString() @MaxLength(1000) clientSecret?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) scopes?: string[];
  @IsOptional() @IsString() @MaxLength(100) groupsClaim?: string;
  @IsOptional() @IsBoolean() autoCreate?: boolean;
  @IsOptional() @IsBoolean() requireApproval?: boolean;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

export class UpdateOidcProviderDto {
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @Matches(/^[a-z0-9][a-z0-9-]{0,62}$/) slug?: string;
  @IsOptional() @IsUrl({ require_tld: false, protocols: ['http', 'https'] }) issuer?: string;
  @IsOptional() @IsString() @Length(1, 300) clientId?: string;
  @IsOptional() @IsString() @MaxLength(1000) clientSecret?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) scopes?: string[];
  @IsOptional() @IsString() @MaxLength(100) groupsClaim?: string;
  @IsOptional() @IsBoolean() autoCreate?: boolean;
  @IsOptional() @IsBoolean() requireApproval?: boolean;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

export class CreateApiKeyDto {
  @IsString() @Length(1, 100) name: string;
  @IsArray() @IsIn(['read', 'write', 'admin'], { each: true }) scopes: ('read' | 'write' | 'admin')[];
  @IsOptional() @IsISO8601() @Type(() => String) expiresAt?: string;
}
