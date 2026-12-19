const { checkRegistryImageExists, setRegistryFetchForTests } = require('../../lib/registry');
const digest = value => `sha256:${value.repeat(64)}`;
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

afterEach(() => setRegistryFetchForTests());

test('reads exposed TCP ports from an authenticated image configuration', async () => {
  const calls = [];
  setRegistryFetchForTests(async (url, options = {}) => {
    calls.push({ url: String(url), auth: options.headers?.Authorization });
    if (calls.length === 1) return json({}, 401, { 'www-authenticate': 'Bearer realm="https://ghcr.io/token"' });
    if (calls.length === 2) return json({ token: 'test-token' });
    if (String(url).includes('/manifests/')) return json({ config: { digest: digest('a') } });
    return json({ config: { ExposedPorts: { '3000/tcp': {}, '53/udp': {} } } });
  });
  const result = await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true });
  expect(result.exposed_ports).toEqual([3000]);
  expect(calls.at(-1).auth).toBe('Bearer test-token');
});

test('does not guess when image platforms expose different ports', async () => {
  setRegistryFetchForTests(async url => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/manifests/v1')) return json({ manifests: [{ digest: digest('a'), platform: { os: 'linux' } }, { digest: digest('b'), platform: { os: 'linux' } }] });
    if (path.includes('/manifests/')) return json({ config: { digest: path.endsWith(digest('a')) ? digest('c') : digest('d') } });
    return json({ config: { ExposedPorts: { [path.endsWith(digest('c')) ? '3000/tcp' : '8080/tcp']: {} } } });
  });
  expect((await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).exposed_ports).toEqual([]);
});

test('reports unavailable metadata without guessing', async () => {
  setRegistryFetchForTests(async () => json({ config: { digest: 'bad' } }));
  expect(await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).toMatchObject({ exists: true, exposed_ports: [], ports_unavailable: true });
});

test('requires readable configuration blobs and rejects invalid ports', async () => {
  setRegistryFetchForTests(async url => String(url).includes('/manifests/')
    ? json({ config: { digest: digest('a') } })
    : json({}, 404));
  expect(await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).toMatchObject({ exposed_ports: [], ports_unavailable: true });

  setRegistryFetchForTests(async url => String(url).includes('/manifests/')
    ? json({ config: { digest: digest('a') } })
    : json({ config: { ExposedPorts: { '65536/tcp': {}, '0/tcp': {}, '443/tcp': {}, '80/tcp': {}, '8080/udp': {} } } }));
  expect((await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).exposed_ports).toEqual([80, 443]);
  setRegistryFetchForTests(async url => String(url).includes('/manifests/') ? json({ config: { digest: digest('a') } }) : json({}));
  expect((await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).exposed_ports).toEqual([]);
});

test('reports unavailable when there are no usable platforms or too many', async () => {
  for (const manifests of [[], [{ digest: digest('a'), platform: { os: 'windows' } }], Array.from({ length: 13 }, () => ({ digest: digest('a'), platform: { os: 'linux' } }))]) {
    setRegistryFetchForTests(async () => json({ manifests }));
    expect(await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).toMatchObject({ exposed_ports: [], ports_unavailable: true });
  }
});

test('requires child manifests to be readable and accepts agreeing platforms', async () => {
  let childAvailable = false;
  setRegistryFetchForTests(async url => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/manifests/v1')) return json({ manifests: [{ digest: digest('a'), platform: { os: 'linux' } }, { digest: digest('b'), platform: { os: 'linux' } }] });
    if (path.includes('/manifests/')) return childAvailable ? json({ config: { digest: digest('c') } }) : json({}, 404);
    return json({ config: { ExposedPorts: { '3000/tcp': {} } } });
  });
  expect(await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).toMatchObject({ exposed_ports: [], ports_unavailable: true });
  childAvailable = true;
  expect((await checkRegistryImageExists('ghcr.io/owner/app:v1', { includePorts: true })).exposed_ports).toEqual([3000]);
});
