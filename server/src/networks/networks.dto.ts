import { IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { IsName, IsV4Cidr, IsV6Cidr } from '../common/validation';
import { PageQuery } from '../common/pagination';

export const COLORS = ['teal', 'blue', 'violet', 'rose', 'amber', 'lime', 'cyan', 'slate'] as const;
const ZONE_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class NetworkQuery extends PageQuery {
  @IsOptional() @IsIn(['true', 'false']) joinable?: 'true' | 'false';
}

export class CreateNetworkDto {
  @IsString() @Length(1, 100) name: string;
  @IsName() slug: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @IsV4Cidr() ipv4Cidr?: string;
  @IsOptional() @IsV6Cidr() ipv6Cidr?: string;
  @IsOptional() @Matches(ZONE_RE) dnsZone?: string;
  @IsOptional() @IsInt() @Min(1280) @Max(9000) mtu?: number;
  @IsOptional() @IsInt() @Min(300) @Max(30 * 24 * 3600) deviceSessionTtlSeconds?: number;
  @IsOptional() @IsIn(COLORS) color?: (typeof COLORS)[number];
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) deviceGroupIds?: string[];
}

export class UpdateNetworkDto {
  @IsOptional() @IsString() @Length(1, 100) name?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @Matches(ZONE_RE) dnsZone?: string;
  @IsOptional() @IsInt() @Min(1280) @Max(9000) mtu?: number;
  @IsOptional() @IsInt() @Min(300) @Max(30 * 24 * 3600) deviceSessionTtlSeconds?: number;
  @IsOptional() @IsIn(COLORS) color?: (typeof COLORS)[number];
  @IsOptional() @IsArray() @IsUUID('all', { each: true }) deviceGroupIds?: string[];
}

export class CreateSegmentDto {
  @IsName() name: string;
  @IsOptional() @IsV4Cidr() ipv4Cidr?: string;
  @IsOptional() @IsV6Cidr() ipv6Cidr?: string;
  @IsIn(['devices', 'machines', 'custom']) purpose: 'devices' | 'machines' | 'custom';
}

export class UpdateSegmentDto {
  @IsOptional() @IsName() name?: string;
  @IsOptional() @IsIn(['devices', 'machines', 'custom']) purpose?: 'devices' | 'machines' | 'custom';
  /** Prefixes can only change while the segment has no peers. */
  @IsOptional() @IsV4Cidr() ipv4Cidr?: string;
  @IsOptional() @IsV6Cidr() ipv6Cidr?: string;
}

export class CreateDnsRecordDto {
  @Matches(/^(\*|[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)*$/, { message: 'name must be a relative DNS name (e.g. nas, *.apps)' })
  name: string;
  @IsIn(['A', 'AAAA', 'CNAME']) type: 'A' | 'AAAA' | 'CNAME';
  @IsString() @MaxLength(253) value: string;
}
