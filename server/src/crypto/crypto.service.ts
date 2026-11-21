import { Global, Injectable, Module } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'crypto';
import { loadConfig } from '../config/configuration';

export type TokenPrefix = 'wrn_' | 'wek_' | 'wgk_' | 'wgt_' | 'wpt_';

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Opaque random token: prefix + 32 bytes base64url. */
export function generateToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString('base64url')}`;
}

/** Display prefix stored next to the hash (e.g. "wek_AbC1"). */
export function displayPrefix(token: string): string {
  return token.slice(0, 8);
}

/**
 * AES-256-GCM envelope for secrets at rest (`*_enc` columns), format
 * `v1:<iv b64>:<tag+ciphertext b64>`. Optional AAD binds a ciphertext to its row.
 */
@Injectable()
export class CryptoService {
  private readonly key: Buffer;

  constructor() {
    this.key = Buffer.from(loadConfig().masterEncryptionKey, 'base64');
    if (this.key.length !== 32) throw new Error('MASTER_ENCRYPTION_KEY must decode to 32 bytes');
  }

  encrypt(plaintext: string, aad?: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${Buffer.concat([tag, enc]).toString('base64')}`;
  }

  decrypt(payload: string, aad?: string): string {
    const [v, ivB64, dataB64] = payload.split(':');
    if (v !== 'v1' || !ivB64 || !dataB64) throw new Error('unsupported ciphertext');
    const raw = Buffer.from(dataB64, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB64, 'base64'));
    if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(0, 16));
    return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString('utf8');
  }

  hashToken(token: string): string {
    return sha256Hex(token);
  }

  safeEqual(a: string, b: string): boolean {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && timingSafeEqual(ba, bb);
  }
}

@Global()
@Module({ providers: [CryptoService], exports: [CryptoService] })
export class CryptoModule {}
