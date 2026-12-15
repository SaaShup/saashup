import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { seed } = require('../integration/seed-billing-snapshots.cjs');

describe('fresh integration billing fixture', () => {
  it('fills only missing calendar days without replacing existing snapshots', async () => {
    const saved = [];
    const existing = { '2026-12-02': { instance_policy: 'owned', records: [{ instance_id: 'existing' }] } };
    await seed({ read: async () => existing, save: async snapshot => saved.push(snapshot) }, new Date('2026-12-03T14:00:00Z'));
    expect(saved).toEqual([
      { date: '2026-12-01', sampled_at: '2026-12-01T00:00:00.000Z', instance_policy: 'owned', records: [] },
      { date: '2026-12-03', sampled_at: '2026-12-03T00:00:00.000Z', instance_policy: 'owned', records: [] },
    ]);
    expect(existing['2026-12-02'].records).toHaveLength(1);
  });

  it('refuses to replace snapshots recorded under an older policy', async () => {
    await expect(seed({ read: async () => ({ '2026-12-01': { records: [] } }), save: async () => {} }, new Date('2026-12-01T12:00:00Z'))).rejects.toThrow('incompatible snapshot');
  });
});
