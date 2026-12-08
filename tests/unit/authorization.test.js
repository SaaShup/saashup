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
  expect(authorization.policy()).toEqual({ view_instances: true, restart_instances: true, delete_instances: true, manage_templates: true });
  expect(setup({ restart_instances: false }).authorization.policy().restart_instances).toBe(false);
});
