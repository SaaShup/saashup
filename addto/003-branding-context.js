const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

async function migrateBranding({ store, state, dataPath, writeState }) {
  const brandings = state.brandings || {};
  const selected = String(state.error_page_branding || '');
  const assets = {};
  for (const branding of Object.values(brandings)) {
    for (const key of ['brand_logo', 'brand_background']) {
      const value = String(branding?.[key] || '');
      if (!value) continue;
      const match = /^\/branding-assets\/([a-f0-9]{12}-(?:logo|bg)\.webp)(?:\?.*)?$/.exec(value);
      if (!match) throw new Error('Unsupported branding asset path.');
      assets[match[1]] = fs.readFileSync(path.join(dataPath, 'branding', match[1])).toString('base64');
    }
  }
  const desired = { brandings, assets, error_page_branding: selected };
  const existing = await store.read();
  if (!isDeepStrictEqual(existing, desired)) {
    if (Object.keys(existing.brandings).length || Object.keys(existing.assets).length || existing.error_page_branding) throw new Error('PaaShup branding differs from local branding; refusing to overwrite.');
    await store.update(() => desired);
  }
  if (!isDeepStrictEqual(await store.read(), desired)) throw new Error('Branding context verification failed.');
  writeState(current => { delete current.brandings; delete current.error_page_branding; return current; });
  for (const file of Object.keys(assets)) fs.unlinkSync(path.join(dataPath, 'branding', file));
}
module.exports = { migrateBranding };
