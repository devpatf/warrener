import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

export class PageQuery {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

export interface List<T> {
  items: T[];
  total: number;
}

export function page<T>(all: T[], q: PageQuery): List<T> {
  const offset = q.offset ?? 0;
  const limit = q.limit ?? 50;
  return { items: all.slice(offset, offset + limit), total: all.length };
}

export const iso = (d: Date | string | null | undefined): string | undefined =>
  d === null || d === undefined ? undefined : new Date(d).toISOString();
