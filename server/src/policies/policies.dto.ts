import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { registerDecorator, ValidationOptions } from 'class-validator';
import { isCanonicalCidr } from '../ipam/ip';
import { NAME_RE, validPorts } from '../common/validation';
import { Selector, Service } from './compiler/types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns an error string or null. */
export function selectorError(s: unknown): string | null {
  if (!s || typeof s !== 'object') return 'selector must be an object';
  const o = s as Record<string, unknown>;
  const keys = Object.keys(o);
  switch (o.type) {
    case 'any':
      return keys.length === 1 ? null : 'any selector takes no other keys';
    case 'user':
    case 'group':
    case 'peer':
    case 'segment':
    case 'network':
    case 'route':
      if (typeof o.id !== 'string' || !UUID_RE.test(o.id)) return `${o.type} selector needs a uuid id`;
      return keys.length === 2 ? null : `${o.type} selector takes only {type, id}`;
    case 'tag':
      if (typeof o.value !== 'string' || !NAME_RE.test(o.value)) return 'tag selector needs a valid tag value';
      return keys.length === 2 ? null : 'tag selector takes only {type, value}';
    case 'cidr':
      if (typeof o.value !== 'string' || !isCanonicalCidr(o.value)) return 'cidr selector needs a canonical CIDR value';
      return keys.length === 2 ? null : 'cidr selector takes only {type, value}';
    case 'internet':
      if (o.via !== undefined && (typeof o.via !== 'string' || !UUID_RE.test(o.via))) return 'internet selector: via must be an exit node id';
      return keys.every((k) => k === 'type' || k === 'via') ? null : 'internet selector takes only {type, via?}';
    default:
      return `unknown selector type ${String(o.type)}`;
  }
}

export function serviceError(s: unknown): string | null {
  if (!s || typeof s !== 'object') return 'service must be an object';
  const o = s as Record<string, unknown>;
  const keys = Object.keys(o);
  if (o.protocol === 'any' || o.protocol === 'icmp') return keys.length === 1 ? null : `${o.protocol} service takes no ports`;
  if (o.protocol === 'tcp' || o.protocol === 'udp') {
    if (typeof o.ports !== 'string' || !validPorts(o.ports)) return 'ports must look like "22", "80,443" or "8000-8100"';
    return keys.length === 2 ? null : 'service takes only {protocol, ports}';
  }
  return `unknown protocol ${String(o.protocol)}`;
}

function listOf(name: string, check: (v: unknown) => string | null, allowEmpty: boolean) {
  return (opts?: ValidationOptions) => (object: object, propertyName: string) =>
    registerDecorator({
      name,
      target: object.constructor,
      propertyName,
      options: opts,
      validator: {
        validate: (v: unknown) => Array.isArray(v) && (allowEmpty || v.length > 0) && v.length <= 200 && v.every((x) => check(x) === null),
        defaultMessage: (args) => {
          const v = args?.value;
          if (!Array.isArray(v)) return `${propertyName} must be an array`;
          if (!allowEmpty && v.length === 0) return `${propertyName} must not be empty`;
          const bad = v.map(check).find((e) => e);
          return `${propertyName}: ${bad ?? 'invalid'}`;
        },
      },
    });
}
export const IsSelectorList = listOf('isSelectorList', selectorError, false);
/** Sources: every selector but `internet` (the internet only ever is a destination). */
export const IsSourceList = listOf(
  'isSourceList',
  (s) => (s && typeof s === 'object' && (s as { type?: unknown }).type === 'internet' ? 'internet can only be a destination' : selectorError(s)),
  false,
);
export const IsServiceList = listOf('isServiceList', serviceError, false);

const POLICY_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,99}$/;

export class PolicyInputDto {
  @Matches(POLICY_NAME, { message: 'name must be 1-100 chars of letters, digits, space, _ . : -' }) name: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsSourceList() sources: Selector[];
  @IsSelectorList() destinations: Selector[];
  @IsServiceList() services: Service[];
}

export class PatchPolicyDto {
  @IsOptional() @Matches(POLICY_NAME) name?: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsSourceList() sources?: Selector[];
  @IsOptional() @IsSelectorList() destinations?: Selector[];
  @IsOptional() @IsServiceList() services?: Service[];
}

export class ApplyPoliciesDto {
  @IsArray() @ArrayMaxSize(1000) @ValidateNested({ each: true }) @Type(() => PolicyInputDto) policies: PolicyInputDto[];
  @IsBoolean() prune: boolean;
}

export class PolicyTestDto {
  @IsObject() from: { peerId?: string; userId?: string; cidr?: string };
  @IsObject() to: { peerId?: string; cidr?: string };
  @IsIn(['tcp', 'udp', 'icmp']) protocol: 'tcp' | 'udp' | 'icmp';
  @IsOptional() @IsInt() @Min(1) @Max(65535) port?: number;
}
