import { WireGuardConfig } from '../netmap/build';
import { defaultWgQuickOptions, forwardingRules, PRIVATE_KEY_PLACEHOLDER, renderWgQuick } from './wg-quick';

const wg: WireGuardConfig = {
  addresses: ['100.64.2.5/32', 'fd3a:12:34:102::5/128'],
  mtu: 1380,
  dns: { servers: ['100.64.0.1', 'fd3a:12:34:100::1'], searchDomains: ['home.warrener.internal'] },
  gateway: { publicKey: 'GW=', endpoint: 'gw.example.org:51820', keepaliveSeconds: 25 },
  allowedIPs: ['100.64.0.1/32', 'fd3a:12:34:100::1/128'],
  overlayIPs: ['100.64.0.0/16', 'fd3a:12:34:100::/56'],
  networks: ['100.64.0.0/16', 'fd3a:12:34:100::/56'],
  routes: [],
};

describe('wg-quick', () => {
  it('renders a plain client config', () => {
    expect(renderWgQuick(wg, PRIVATE_KEY_PLACEHOLDER, defaultWgQuickOptions(wg), 'Warrener · nas')).toBe(
      [
        '# Warrener · nas',
        '[Interface]',
        'PrivateKey = <PRIVATE KEY>',
        'Address = 100.64.2.5/32, fd3a:12:34:102::5/128',
        'DNS = 100.64.0.1, fd3a:12:34:100::1, home.warrener.internal',
        'MTU = 1380',
        '',
        '[Peer]',
        'PublicKey = GW=',
        'Endpoint = gw.example.org:51820',
        'AllowedIPs = 100.64.0.0/16, fd3a:12:34:100::/56',
        'PersistentKeepalive = 25',
        '',
      ].join('\n'),
    );
  });

  it('drops IPv6 and DNS on request and can use the allowed targets only', () => {
    const out = renderWgQuick(wg, 'K', { routes: 'allowed', ipv6: false, dns: false, forwarding: false });
    expect(out).toContain('Address = 100.64.2.5/32\n');
    expect(out).not.toContain('DNS =');
    expect(out).toContain('AllowedIPs = 100.64.0.1/32\n');
  });

  it('adds forwarding and masquerade for approved subnets only', () => {
    const router = {
      ...wg,
      routes: [
        { cidr: '192.168.50.0/24', mode: 'masquerade' as const, status: 'approved' },
        { cidr: '10.9.0.0/16', mode: 'routed' as const, status: 'pending' },
      ],
    };
    expect(defaultWgQuickOptions(router).forwarding).toBe(true);
    expect(forwardingRules(router, true)).toEqual({
      up: [
        'sysctl -q -w net.ipv4.ip_forward=1',
        'iptables -I FORWARD -i %i -j ACCEPT; iptables -I FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
        'iptables -t nat -A POSTROUTING -s 100.64.0.0/16 ! -o %i -j MASQUERADE',
      ],
      down: [
        'iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
        'iptables -t nat -D POSTROUTING -s 100.64.0.0/16 ! -o %i -j MASQUERADE',
      ],
    });
    const routed = { ...router, routes: [{ cidr: 'fd00:50::/64', mode: 'routed' as const, status: 'approved' }] };
    expect(forwardingRules(routed, true).up).toEqual([
      'sysctl -q -w net.ipv6.conf.all.forwarding=1',
      'ip6tables -I FORWARD -i %i -j ACCEPT; ip6tables -I FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
    ]);
    expect(forwardingRules(routed, false)).toEqual({ up: [], down: [] });
    const out = renderWgQuick(router, 'K', defaultWgQuickOptions(router));
    expect(out).toMatch(/MTU = 1380\nPostUp = sysctl -q -w net.ipv4.ip_forward=1\n/);
    expect(out).toContain('PostDown = iptables -t nat -D POSTROUTING');
  });
});
