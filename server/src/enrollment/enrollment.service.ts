import { Inject, Injectable } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Length, Min } from 'class-validator';
import { sql } from 'kysely';
import { Db, KYSELY, Trx } from '../database/database.module';
import { EnrollmentKeyRow } from '../database/database.types';
import { AuditService } from '../audit/audit.service';
import { displayPrefix, generateToken, sha256Hex } from '../crypto/crypto.service';
import { Actor } from '../common/principal';
import { badRequest, notFound, unauthorized } from '../common/errors';
import { iso } from '../common/pagination';
import { IsTagList } from '../common/validation';

export class CreateEnrollmentKeyDto {
  @IsIn(['machine', 'gateway']) kind: 'machine' | 'gateway';
  @IsString() @Length(1, 100) name: string;
  @IsOptional() @IsUUID() networkId?: string;
  @IsOptional() @IsUUID() segmentId?: string;
  @IsBoolean() reusable: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) maxUses?: number;
  @IsOptional() @IsTagList() tags?: string[];
  @IsOptional() @IsBoolean() ephemeral?: boolean;
  @IsOptional() @IsISO8601() expiresAt?: string;
}

export function toEnrollmentKey(k: EnrollmentKeyRow) {
  return {
    id: k.id,
    kind: k.kind,
    name: k.name,
    prefix: k.prefix,
    networkId: k.network_id ?? undefined,
    segmentId: k.segment_id ?? undefined,
    reusable: k.reusable,
    maxUses: k.max_uses ?? undefined,
    uses: k.uses,
    tags: k.tags,
    ephemeral: k.ephemeral,
    expiresAt: iso(k.expires_at),
    revokedAt: iso(k.revoked_at),
    createdAt: iso(k.created_at)!,
  };
}

/** Why a key cannot be used right now (null = usable). */
export function keyProblem(k: Pick<EnrollmentKeyRow, 'revoked_at' | 'expires_at' | 'reusable' | 'uses' | 'max_uses'>, now = Date.now()): string | null {
  if (k.revoked_at) return 'revoked';
  if (k.expires_at && k.expires_at.getTime() <= now) return 'expired';
  if (!k.reusable && k.uses >= 1) return 'already used';
  if (k.max_uses !== null && k.uses >= k.max_uses) return 'usage limit reached';
  return null;
}

@Injectable()
export class EnrollmentService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const rows = await this.db.selectFrom('enrollment_keys').selectAll().orderBy('created_at', 'desc').execute();
    return { items: rows.map(toEnrollmentKey), total: rows.length };
  }

  async create(b: CreateEnrollmentKeyDto, actor: Actor, userId?: string) {
    let networkId: string | null = null;
    let segmentId: string | null = null;
    if (b.kind === 'machine') {
      if (!b.networkId) throw badRequest('networkId is required for machine keys', 'NETWORK_REQUIRED');
      const n = await this.db.selectFrom('networks').select('id').where('id', '=', b.networkId).executeTakeFirst();
      if (!n) throw notFound('Network not found');
      networkId = n.id;
      if (b.segmentId) {
        const s = await this.db.selectFrom('segments').select(['id', 'network_id']).where('id', '=', b.segmentId).executeTakeFirst();
        if (!s || s.network_id !== networkId) throw badRequest('Segment does not belong to the network', 'INVALID_SEGMENT');
        segmentId = s.id;
      } else {
        const s = await this.db
          .selectFrom('segments')
          .select('id')
          .where('network_id', '=', networkId)
          .where('purpose', '=', 'machines')
          .orderBy('created_at')
          .executeTakeFirst();
        segmentId = s?.id ?? null;
        if (!segmentId) throw badRequest('Network has no machines segment; pass segmentId', 'INVALID_SEGMENT');
      }
    }
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) throw badRequest('expiresAt must be in the future');
    const token = generateToken(b.kind === 'gateway' ? 'wgk_' : 'wek_');
    const k = await this.db
      .insertInto('enrollment_keys')
      .values({
        kind: b.kind,
        name: b.name,
        prefix: displayPrefix(token),
        token_hash: sha256Hex(token),
        network_id: networkId,
        segment_id: segmentId,
        reusable: b.reusable,
        max_uses: b.maxUses ?? null,
        tags: b.kind === 'machine' ? [...new Set(b.tags ?? [])].sort() : [],
        ephemeral: b.kind === 'machine' ? (b.ephemeral ?? false) : false,
        expires_at: b.expiresAt ? new Date(b.expiresAt) : null,
        created_by: userId ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'enrollment_key.create', { type: 'enrollment_key', id: k.id, name: k.name }, { kind: k.kind, reusable: k.reusable, tags: k.tags });
    return { ...toEnrollmentKey(k), token };
  }

  async revoke(id: string, actor: Actor) {
    const k = await this.db
      .updateTable('enrollment_keys')
      .set({ revoked_at: sql`coalesce(revoked_at, now())` })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst();
    if (!k) throw notFound('Enrollment key not found');
    await this.audit.record(null, actor, 'enrollment_key.revoke', { type: 'enrollment_key', id, name: k.name });
  }

  /** Validates and consumes one use of a key inside the enrollment transaction. */
  async consume(trx: Trx, token: string): Promise<EnrollmentKeyRow> {
    const kind = token.startsWith('wgk_') ? 'gateway' : token.startsWith('wek_') ? 'machine' : null;
    if (!kind) throw unauthorized('Invalid enrollment key', 'INVALID_ENROLLMENT_KEY');
    const k = await trx.selectFrom('enrollment_keys').selectAll().where('token_hash', '=', sha256Hex(token)).forUpdate().executeTakeFirst();
    if (!k || k.kind !== kind) throw unauthorized('Invalid enrollment key', 'INVALID_ENROLLMENT_KEY');
    const problem = keyProblem(k);
    if (problem) throw unauthorized(`Enrollment key ${problem}`, 'INVALID_ENROLLMENT_KEY');
    await trx.updateTable('enrollment_keys').set({ uses: sql`uses + 1` }).where('id', '=', k.id).execute();
    return k;
  }
}
