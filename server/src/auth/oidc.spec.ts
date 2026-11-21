import { groupValues, safeReturnTo } from './oidc.service';

describe('OIDC helpers', () => {
  it.each([
    [['admins', 'family', 'admins', 3, ''], ['admins', 'family']],
    ['admins family,ops', ['admins', 'family', 'ops']],
    [undefined, []],
    [{ a: 1 }, []],
  ])('groupValues(%j) → %j', (claim, out) => {
    expect(groupValues(claim)).toEqual(out);
  });

  it.each([
    ['/#/peers', '/#/peers'],
    ['/oauth/authorize?x=1', '/oauth/authorize?x=1'],
    ['//evil.example', '/'],
    ['https://evil.example', '/'],
    ['/\\evil', '/'],
    [undefined, '/'],
  ])('safeReturnTo(%p) → %p', (v, out) => {
    expect(safeReturnTo(v)).toBe(out);
  });
});
