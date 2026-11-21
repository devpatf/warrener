import { registerDecorator, ValidationOptions } from 'class-validator';
import { isCanonicalCidr, parseCidr, parseIp } from '../ipam/ip';

export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PORTS_RE = /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/;

export function validPorts(s: string): boolean {
  if (!PORTS_RE.test(s)) return false;
  return s.split(',').every((part) => {
    const [a, b] = part.split('-').map(Number);
    if (a < 1 || a > 65535) return false;
    if (b !== undefined && (b < a || b > 65535)) return false;
    return true;
  });
}

function make(name: string, test: (v: unknown) => boolean, message: string) {
  return (opts?: ValidationOptions) =>
    (object: object, propertyName: string) =>
      registerDecorator({
        name,
        target: object.constructor,
        propertyName,
        options: { message: `${propertyName} ${message}`, ...opts },
        validator: { validate: (v: unknown) => test(v) },
      });
}

export const IsCanonicalCidr = make('isCanonicalCidr', (v) => typeof v === 'string' && isCanonicalCidr(v), 'must be a canonical CIDR (e.g. 10.0.0.0/8)');
export const IsV4Cidr = make('isV4Cidr', (v) => typeof v === 'string' && isCanonicalCidr(v) && parseCidr(v)!.family === 4, 'must be a canonical IPv4 CIDR');
export const IsV6Cidr = make('isV6Cidr', (v) => typeof v === 'string' && isCanonicalCidr(v) && parseCidr(v)!.family === 6, 'must be a canonical IPv6 CIDR');
export const IsIpAddress = make('isIpAddress', (v) => typeof v === 'string' && parseIp(v) !== null, 'must be an IP address');
export const IsWgKey = make('isWgKey', (v) => typeof v === 'string' && /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/.test(v), 'must be a base64 WireGuard public key');
export const IsName = make('isName', (v) => typeof v === 'string' && NAME_RE.test(v), 'must match ^[a-z0-9][a-z0-9-]{0,62}$');
export const IsTagList = make('isTagList', (v) => Array.isArray(v) && v.every((t) => typeof t === 'string' && NAME_RE.test(t)), 'must be a list of names matching ^[a-z0-9][a-z0-9-]{0,62}$');
export const IsPorts = make('isPorts', (v) => typeof v === 'string' && validPorts(v), 'must be ports like "22", "80,443" or "8000-8100"');

/** Lowercases + reduces any hostname to a valid peer name. */
export function toPeerName(hostname: string): string {
  const s = hostname
    .toLowerCase()
    .split('.')[0]
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 63);
  return s || 'peer';
}
