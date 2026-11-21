import { compile } from '../policies/compiler/compile';
import { fixture, IDS } from '../policies/compiler/fixture';
import { resourcesFor } from './resources';

describe('me/resources', () => {
  it('lists peers reachable by the user device with services', () => {
    const s = fixture();
    const r = resourcesFor(s, compile(s), IDS.alice);
    const names = r.map((x) => x.name);
    expect(names).toEqual(expect.arrayContaining(['cobalt', 'hydra', 'labbox']));
    const labbox = r.find((x) => x.name === 'labbox')!;
    // ssh + office-lab any → any
    expect(labbox.services).toEqual([{ protocol: 'any' }]);
    expect(labbox.dnsName).toBe('labbox.lab.warrener.internal');
    expect(r.find((x) => x.name === 'cobalt')!.services).toEqual([{ protocol: 'tcp', ports: '22' }]);
    expect(names).not.toContain('alice-laptop');
  });

  it('works by identity for a user without active device and lists route resources', () => {
    const s = fixture();
    const r = resourcesFor(s, compile(s), IDS.bob);
    expect(r).toEqual([{ name: 'router 192.168.1.20/32', address: '192.168.1.20', cidr: '192.168.1.20/32', services: [{ protocol: 'tcp', ports: '445' }], via: 'route' }]);
  });
});
