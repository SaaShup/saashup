const { createAuthorization } = require('../../lib/authorization');

function setup(policy = {}) {
  const select = vi.fn((input) => ({ ...input, token: 'stored', owner_env_var: 'SAASHUP_OWNER' }));
  const authorization = createAuthorization({
    oidcAuth: { enabled: true }, isAdminAllowed: (req) => req.authUser?.email === 'admin@example.com',
    selectedProfileConfig: select, readState: () => ({ owner_policy: policy }),
    labelMapFromContainer: (item) => item.labels || {}, templateLabelValue: (labels, key) => labels[key],
    containerEnvValue: (item, key) => item.env?.[key], ownerEnvVarName: (config) => config.owner_env_var,
  });
  return { authorization, select };
}

test('owner checks use the authenticated email, recorded owner, and stored profile', () => {
  const { authorization, select } = setup();
  const user = { authUser: { email: 'Owner@Example.com' } };
  const config = authorization.trustedProfile({ profile: 'prod', token: 'attacker', netbox: 'https://attacker', tag: 'other' });
  expect(select).toHaveBeenCalledWith({ profile: 'prod', config_profile: 'prod' });
  expect(config.token).toBe('stored');
  expect(authorization.ownsContainer(user, { env: { SAASHUP_OWNER: 'owner@example.com' } }, config)).toBe(true);
  expect(authorization.ownsContainer(user, { labels: { owner: 'other@example.com' }, env: { SAASHUP_OWNER: 'owner@example.com' } }, config)).toBe(false);
  expect(authorization.ownsContainer({ headers: { 'x-forwarded-email': 'owner@example.com' } }, { labels: { owner: 'owner@example.com' } }, config)).toBe(false);
});

test('protected endpoints require OIDC and an explicit administrator allowlist', () => {
  const make = (enabled, adminAllowedEmails) => createAuthorization({
    oidcAuth: { enabled, loginRequired: (req, res, next) => req.authUser ? next() : res.status(401).json({}) },
    adminAllowedEmails, isAdminAllowed: (req) => adminAllowedEmails.includes(req.authUser?.email),
    selectedProfileConfig: () => ({}), readState: () => ({}),
  });
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json() { return this; } });
  let res = response();
  make(false, ['admin@example.com']).requireProtectedLogin({}, res, () => { throw Error('unexpected access'); });
  expect(res.statusCode).toBe(503);
  res = response();
  make(true, ['admin@example.com']).requireProtectedAdmin({}, res, () => { throw Error('unexpected access'); });
  expect(res.statusCode).toBe(401);
  res = response();
  make(true, []).requireProtectedAdmin({ authUser: { email: 'admin@example.com' } }, res, () => { throw Error('unexpected access'); });
  expect(res.statusCode).toBe(403);
  const next = vi.fn();
  make(true, ['admin@example.com']).requireProtectedAdmin({ authUser: { email: 'admin@example.com' } }, response(), next);
  expect(next).toHaveBeenCalledOnce();
});

test('administrator middleware distinguishes anonymous, ordinary and administrator users', () => {
  const { authorization } = setup();
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } });
  const anonymous = response(); authorization.requireAdmin({}, anonymous, () => { throw new Error('unexpected'); });
  expect(anonymous.statusCode).toBe(401);
  const user = response(); authorization.requireAdmin({ authUser: { email: 'user@example.com' } }, user, () => { throw new Error('unexpected'); });
  expect(user.statusCode).toBe(403);
  const next = vi.fn(); authorization.requireAdmin({ authUser: { email: 'admin@example.com' } }, response(), next);
  expect(next).toHaveBeenCalledOnce();
  expect(authorization.ownsContainer({ authUser: { email: 'owner@example.com' } }, { labels: { creator: 'OWNER@example.com' } }, {})).toBe(true);
});
