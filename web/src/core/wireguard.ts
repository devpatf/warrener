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

// Same rendering as server/src/peers/wg-quick.ts (MCP templates); keep both in step.
export interface ConfigOptions {
  /** 'overlay' = everything behind the gateway (policies stay at the gateway); 'allowed' = current policy targets only. */
  routes: 'overlay' | 'allowed';
  ipv6: boolean;
  dns: boolean;
  /** PostUp/PostDown rules that make a Linux host forward (and masquerade) for its approved subnets. */
  forwarding: boolean;
}

export const hasApprovedRoutes = (wg: Pick<WireGuardConfig, 'routes'>) => wg.routes.some((r) => r.status === 'approved');

export const defaultOptions = (wg: Pick<WireGuardConfig, 'routes'>): ConfigOptions => ({ routes: 'overlay', ipv6: true, dns: true, forwarding: hasApprovedRoutes(wg) });

const isV6 = (x: string) => x.includes(':');

/** Linux forwarding for a subnet router without agent: accept wrn traffic, masquerade overlay sources if a route asks for it. */
export function forwardingRules(wg: Pick<WireGuardConfig, 'routes' | 'networks'>, ipv6: boolean): { up: string[]; down: string[] } {
  const routes = wg.routes.filter((r) => r.status === 'approved');
  const up: string[] = [];
  const down: string[] = [];
  for (const fam of ipv6 ? [4, 6] : [4]) {
    const mine = routes.filter((r) => isV6(r.cidr) === (fam === 6));
    if (!mine.length) continue;
    const ipt = fam === 6 ? 'ip6tables' : 'iptables';
    up.push(fam === 6 ? 'sysctl -q -w net.ipv6.conf.all.forwarding=1' : 'sysctl -q -w net.ipv4.ip_forward=1');
    const fwd = ['FORWARD -i %i -j ACCEPT', 'FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT'];
    up.push(fwd.map((r) => `${ipt} -I ${r}`).join('; '));
    down.push(fwd.map((r) => `${ipt} -D ${r}`).join('; '));
    if (mine.some((r) => r.mode === 'masquerade')) {
      for (const src of wg.networks.filter((n) => isV6(n) === (fam === 6))) {
        up.push(`${ipt} -t nat -A POSTROUTING -s ${src} ! -o %i -j MASQUERADE`);
        down.push(`${ipt} -t nat -D POSTROUTING -s ${src} ! -o %i -j MASQUERADE`);
      }
    }
  }
  return { up, down };
}

/** wg-quick format; also what the WireGuard apps import from a file or QR code. */
export function renderConfig(wg: WireGuardConfig, privateKey: string, o: ConfigOptions, comment?: string): string {
  const fam = (xs: string[]) => (o.ipv6 ? xs : xs.filter((x) => !isV6(x)));
  const dns = o.dns ? [...fam(wg.dns.servers), ...wg.dns.searchDomains] : [];
  const fw = o.forwarding ? forwardingRules(wg, o.ipv6) : { up: [], down: [] };
  return [
    ...(comment ? [`# ${comment}`] : []),
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${fam(wg.addresses).join(', ')}`,
    ...(dns.length ? [`DNS = ${dns.join(', ')}`] : []),
    `MTU = ${wg.mtu}`,
    ...fw.up.map((x) => `PostUp = ${x}`),
    ...fw.down.map((x) => `PostDown = ${x}`),
    '',
    '[Peer]',
    `PublicKey = ${wg.gateway.publicKey}`,
    `Endpoint = ${wg.gateway.endpoint}`,
    `AllowedIPs = ${fam(o.routes === 'overlay' ? wg.overlayIPs : wg.allowedIPs).join(', ')}`,
    `PersistentKeepalive = ${wg.gateway.keepaliveSeconds}`,
    '',
  ].join('\n');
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
