const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEnrollmentInstanceLimit } = require('../../lib/enrollment-instance-limit');

test('counts an enrollment across owners and pages, including stopped containers', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce({ payload: { results: [{ labels: { name: 'Guide', owner: 'alice' }, state: 'running' }], next: '/next' } })
    .mockResolvedValueOnce({ payload: { results: [{ labels: { name: 'guide', owner: 'bob' }, state: 'stopped' }, { labels: { name: 'other' } }], next: null } });
  const limit = createEnrollmentInstanceLimit({ dataPath: os.tmpdir(), PaaShupClient: class { constructor() { this.request = request; } }, hostIdQuery: async () => ({ host_id: [1] }), labelMapFromContainer: c => c.labels, templateLabelValue: (labels, key) => labels[key] });
  expect(await limit.count({ netbox: 'http://paashup', token: 'token' }, 'guide')).toBe(2);
  expect(request).toHaveBeenCalledTimes(2);
});

test('locks concurrent creates per profile and enrollment until released', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saashup-enrollment-lock-'));
  try {
    const limit = createEnrollmentInstanceLimit({ dataPath: dir });
    expect(limit.acquire({}, 'p', 'Guide')).toBeNull();
    const release = limit.acquire({ enrollment_instance_limit: 5 }, 'p', 'Guide');
    expect(() => limit.acquire({ enrollment_instance_limit: 5 }, 'P', 'guide')).toThrow('in progress');
    const other = limit.acquire({ enrollment_instance_limit: 5 }, 'p', 'other');
    other(); release(); release();
    limit.acquire({ enrollment_instance_limit: 5 }, 'p', 'guide')();
    expect(limit.limit({ enrollment_instance_limit: 0 })).toBe(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fails closed when the inventory response is malformed', async () => {
  const limit = createEnrollmentInstanceLimit({ dataPath: os.tmpdir(), PaaShupClient: class { async request() { return { payload: {} }; } }, hostIdQuery: async () => ({}), labelMapFromContainer: c => c.labels, templateLabelValue: (labels, key) => labels[key] });
  await expect(limit.count({ netbox: 'http://paashup', token: 'token' }, 'guide')).rejects.toThrow('invalid');
});
