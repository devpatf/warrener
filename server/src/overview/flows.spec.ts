import { compile } from '../policies/compiler/compile';
import { fixture, IDS } from '../policies/compiler/fixture';
import { Snapshot } from '../netmap/snapshot';
import { topologyFlows } from './flows';

const seg = (id: string) => ({ kind: 'segment', id });
const flowsOf = (s: Snapshot) =>
  topologyFlows(s, compile(s)).map((f) => ({ from: f.from, to: f.to, policies: f.policies.map((p) => p.name) }));

describe('topology flows', () => {
  it('derives directed segment/route edges from the compiled rules', () => {
    const flows = flowsOf(fixture());
    // admins (alice, carol: home devices) → tag server (cobalt, hydra: home machines; labbox: lab machines)
    expect(flows).toContainEqual({ from: seg(IDS.homeDevices), to: seg(IDS.homeMachines), policies: ['admins-ssh'] });
    // monitoring (hydra) → server: an intra-segment edge, and home machines → lab machines via two policies
    expect(flows).toContainEqual({ from: seg(IDS.homeMachines), to: seg(IDS.homeMachines), policies: ['monitoring'] });
    expect(flows).toContainEqual({ from: seg(IDS.homeMachines), to: seg(IDS.labMachines), policies: ['monitoring', 'office-lab'] });
    // nothing allows lab → home: one-way
    expect(flows.some((f) => f.from.id === IDS.labMachines && f.to.id.startsWith('s-home'))).toBe(false);
  });

  it('includes approved routes as endpoints and skips empty segments', () => {
    const s = fixture();
    s.activeUserIds.push(IDS.carol); // carol is in admins; bob (family) has an expired session
    s.groupMembers[IDS.family] = [IDS.carol];
    const flows = flowsOf(s);
    expect(flows).toContainEqual({ from: seg(IDS.homeDevices), to: { kind: 'route', id: IDS.lan }, policies: ['nas'] });
    // lab devices has no active peer → never an endpoint
    expect(flows.some((f) => f.from.id === IDS.labDevices || f.to.id === IDS.labDevices)).toBe(false);
  });

  it('is stable (sorted) and empty without rules', () => {
    const s = fixture();
    expect(topologyFlows(s, compile(s))).toEqual(topologyFlows(s, compile(s)));
    s.policies = [];
    expect(topologyFlows(s, compile(s))).toEqual([]);
  });
});
