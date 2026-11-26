/**
 * wg-quick rendering of a WireGuardConfig. The dashboard has the same logic (web/src/core/wireguard.ts) and fills
 * in the private key it generated; the server only ever renders a template with a placeholder (MCP).
 */
import { WireGuardConfig } from '../netmap/build';

export const PRIVATE_KEY_PLACEHOLDER = '<PRIVATE KEY>';

export interface WgQuickOptions {
  /** 'overlay' = everything behind the gateway (policies stay at the gateway); 'allowed' = current policy targets only. */
  routes: 'overlay' | 'allowed';
  ipv6: boolean;
  dns: boolean;
  /** PostUp/PostDown rules that make a Linux host forward (and masquerade) for its approved subnets. */
  forwarding: boolean;
}

export const hasApprovedRoutes = (wg: Pick<WireGuardConfig, 'routes'>) => wg.routes.some((r) => r.status === 'approved');

export function defaultWgQuickOptions(wg: Pick<WireGuardConfig, 'routes'>): WgQuickOptions {
  return { routes: 'overlay', ipv6: true, dns: true, forwarding: hasApprovedRoutes(wg) };
}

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
    const fwd = [`FORWARD -i %i -j ACCEPT`, `FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`];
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

export function renderWgQuick(wg: WireGuardConfig, privateKey: string, o: WgQuickOptions, comment?: string): string {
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
