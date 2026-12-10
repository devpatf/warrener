import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsBoolean,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { IsName, IsTagList, IsWgKey } from '../common/validation';

export class EnrollDto {
  @IsString() @MaxLength(200) enrollmentKey: string;
  @IsWgKey() publicKey: string;
  @IsString() @Length(1, 253) hostname: string;
  @IsOptional() @IsName() name?: string;
  @IsOptional() @IsString() @MaxLength(100) os?: string;
  @IsOptional() @IsString() @MaxLength(100) version?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(64) @IsString({ each: true }) advertiseRoutes?: string[];
  @IsOptional() @IsBoolean() advertiseExit?: boolean;
  @IsOptional() @IsString() @MaxLength(15) exitEgress?: string;
  @IsOptional() @IsTagList() tags?: string[];
  @IsOptional() @Matches(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$/, { message: 'endpoint must be host:port' }) endpoint?: string;
  @IsOptional() @IsInt() @Min(1) @Max(65535) listenPort?: number;
}

export class DeviceDto {
  @IsOptional() @IsUUID() networkId?: string;
  @IsWgKey() publicKey: string;
  @IsString() @Length(1, 253) hostname: string;
  @IsString() @MaxLength(100) os: string;
  @IsString() @MaxLength(100) version: string;
}

export class NetmapQuery {
  @IsOptional() @IsString() @MaxLength(20) since?: string;
  @IsOptional() @IsString() @MaxLength(128) hash?: string;
}

export class WgStatDto {
  @IsString() @MaxLength(64) publicKey: string;
  @IsOptional() @IsISO8601() lastHandshake?: string;
  @IsNumber() @Min(0) rxBytes: number;
  @IsNumber() @Min(0) txBytes: number;
  @IsOptional() @IsString() @MaxLength(100) endpoint?: string;
}

export class PolicyCounterDto {
  @IsUUID() policyId: string;
  @IsNumber() @Min(0) packets: number;
  @IsNumber() @Min(0) bytes: number;
}

export class ExitStatusDto {
  @IsBoolean() egressUp: boolean;
}

export class StatusDto {
  @IsOptional() @IsInt() @Min(0) appliedRevision?: number;
  @IsOptional() @IsString() @MaxLength(128) appliedHash?: string;
  @IsOptional() @IsString() @MaxLength(2000) error?: string;
  @IsOptional() @IsString() @MaxLength(100) version?: string;
  @IsOptional() @IsNumber() @Min(0) uptimeSeconds?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(10000) @ValidateNested({ each: true }) @Type(() => WgStatDto) wg?: WgStatDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(10000) @ValidateNested({ each: true }) @Type(() => PolicyCounterDto) policyCounters?: PolicyCounterDto[];
  @IsOptional() @ValidateNested() @Type(() => ExitStatusDto) exit?: ExitStatusDto;
}

export class AdvertiseItemDto {
  @IsString() @MaxLength(64) cidr: string;
  @IsOptional() @IsIn(['masquerade', 'routed']) mode?: 'masquerade' | 'routed';
}

export class AdvertiseDto {
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => AdvertiseItemDto) advertise: AdvertiseItemDto[];
}

export class ExitAdvertiseDto {
  @IsBoolean() advertise: boolean;
  @IsOptional() @IsString() @MaxLength(15) egress?: string;
}

export class ExitProfileSelectDto {
  @ValidateIf((_, v) => v !== null) @IsUUID() profileId: string | null;
}
