// WireGuard key pairs and wg-quick configs, built entirely in the browser: the private key never
// reaches the server (spec §13). crypto.subtle is unavailable on plain-http deployments, so X25519
// comes from @noble/curves; randomness from crypto.getRandomValues (available in every context).
import { x25519 } from '@noble/curves/ed25519.js';
import type { WireGuardConfig } from '../api/types';

export interface KeyPair {
  privateKey: string;
  publicKey: string;
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Public key for a 32-byte secret (X25519 clamps internally, like `wg pubkey`). */
export function publicKeyOf(secret: Uint8Array): string {
  return b64(x25519.getPublicKey(secret));
}

/** Like `wg genkey | tee priv | wg pubkey`. */
export function generateKeyPair(): KeyPair {
  const sk = new Uint8Array(32);
  crypto.getRandomValues(sk);
  // Clamp as wg genkey does, so the file holds the canonical form.
  sk[0] &= 248;
  sk[31] = (sk[31] & 127) | 64;
  const pair = { privateKey: b64(sk), publicKey: publicKeyOf(sk) };
  sk.fill(0);
  return pair;
}

export interface ConfigOptions {
  /** 'overlay' = everything behind the gateway (policies stay at the gateway); 'allowed' = current policy targets only. */
  routes: 'overlay' | 'allowed';
  ipv6: boolean;
  dns: boolean;
}

export const DEFAULT_OPTIONS: ConfigOptions = { routes: 'overlay', ipv6: true, dns: true };

const v4only = (xs: string[], ipv6: boolean) => (ipv6 ? xs : xs.filter((x) => !x.includes(':')));

/** wg-quick format; also what the WireGuard apps import from a file or QR code. */
export function renderConfig(wg: WireGuardConfig, privateKey: string, o: ConfigOptions, comment?: string): string {
  const dns = o.dns ? [...v4only(wg.dns.servers, o.ipv6), ...wg.dns.searchDomains] : [];
  const lines = [
    ...(comment ? [`# ${comment}`] : []),
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${v4only(wg.addresses, o.ipv6).join(', ')}`,
    ...(dns.length ? [`DNS = ${dns.join(', ')}`] : []),
    `MTU = ${wg.mtu}`,
    '',
    '[Peer]',
    `PublicKey = ${wg.gateway.publicKey}`,
    `Endpoint = ${wg.gateway.endpoint}`,
    `AllowedIPs = ${v4only(o.routes === 'overlay' ? wg.overlayIPs : wg.allowedIPs, o.ipv6).join(', ')}`,
    `PersistentKeepalive = ${wg.gateway.keepaliveSeconds}`,
    '',
  ];
  return lines.join('\n');
}

/** wg-quick takes the interface name from the file name: at most 15 characters. */
export function configFileName(networkSlug: string): string {
  return `wrn-${networkSlug}`.slice(0, 15).replace(/-+$/, '');
}

export function downloadText(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
