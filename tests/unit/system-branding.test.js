const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { renderError404Html } = require('../../api/system');

test('404 branding safely resolves local assets, escapes text and falls back on invalid values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'error-branding-'));
  const publicPath = path.resolve(__dirname, '../../public');
  try {
    fs.mkdirSync(path.join(dir, 'branding'));
    fs.writeFileSync(path.join(dir, 'branding', 'abc123abc123-logo.webp'), 'logo');
    const html = renderError404Html(publicPath, dir, '', { brand_logo: '/branding-assets/abc123abc123-logo.webp', brand_primary: 'invalid', brand_url: 'javascript:alert(1)', brand_footer: '<unsafe>' });
    expect(html).toContain(`data:image/webp;base64,${Buffer.from('logo').toString('base64')}`);
    expect(html).toContain('&lt;unsafe&gt;');
    expect(html).toContain('#246bfe');
    expect(html).not.toContain('javascript:alert(1)');
    const missing = renderError404Html(publicPath, dir, '', { brand_logo: '/branding-assets/abc123abc123-bg.webp' });
    expect(missing).toContain('SaaShup');
    const invalid = renderError404Html(publicPath, dir, '', { brand_logo: '/branding-assets/../secret' });
    expect(invalid).toContain('SaaShup');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('404 branding renders stored context assets and uses the public app URL when configured', () => {
  const publicPath = path.resolve(__dirname, '../../public');
  const branding = {
    brand_logo: '/branding-assets/abc123abc123-logo.webp?v=2',
    brand_background: '/branding-assets/abc123abc123-bg.webp',
    brand_primary: '#AABBCC', brand_url: 'https://example.test/?x=1&y=2',
    _assets: { 'abc123abc123-logo.webp': 'bG9nbw==', 'abc123abc123-bg.webp': 'YmFja2dyb3VuZA==' },
  };
  const inline = renderError404Html(publicPath, os.tmpdir(), '', branding);
  expect(inline).toContain('data:image/webp;base64,bG9nbw==');
  expect(inline).toContain('data:image/webp;base64,YmFja2dyb3VuZA==');
  expect(inline).toContain('#aabbcc');
  expect(inline).toContain('https://example.test/?x=1&amp;y=2');
  const absolute = renderError404Html(publicPath, os.tmpdir(), 'https://app.example.test', branding);
  expect(absolute).toContain('https://app.example.test/branding-assets/abc123abc123-logo.webp?v=2');
  expect(absolute).toContain('https://app.example.test/branding-assets/abc123abc123-bg.webp');
});

test('system pages enforce enrollment permissions and tolerate unavailable branding', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerSystemRoutes } = require('../../api/system');
  const app = express();
  const auth = { enabled: true, attachUser: (req, _res, next) => { if (req.get('x-user')) req.authUser = { email: req.get('x-user') }; next(); }, loginRequired: (_req, res) => res.status(401).end(), rejectInvalidBearer: (req, res) => { if (req.get('x-invalid')) { res.status(401).end(); return true; } return false; }, login: (_req, res) => res.redirect('/login-target'), logout: (_req, res) => res.redirect('/logout-target'), callback: (_req, res) => res.sendStatus(200) };
  registerSystemRoutes(app, { authUserFromRequest: req => req.authUser || {}, dataPath: os.tmpdir(), oidcAuth: auth, packageJson: { name: 'test', version: '1' }, publicPath: path.resolve(__dirname, '../../public'), readState: () => ({}), requireAdmin: (_req, _res, next) => next(), isAdminAllowed: req => req.authUser?.email === 'admin@example.test', canCreatePublicImage: () => false, brandingStore: { read: async () => { throw new Error('offline'); } } });
  for (const route of ['/enroll', '/enroll.html']) {
    await request(app).get(route).set('x-invalid', 'yes').expect(401);
    await request(app).get(route).expect(401);
    await request(app).get(route).set('x-user', 'buyer@example.test').expect(403);
    await request(app).get(route).set('x-user', 'admin@example.test').expect(200).expect('Cache-Control', /no-store/);
  }
  await request(app).get('/api/error-pages/404').expect(404).expect(res => { expect(res.text).toContain('SaaShup'); });
  await request(app).get('/login').expect(302).expect('Location', '/login-target');
  await request(app).get('/logout').expect(302).expect('Location', '/logout-target');
});

test('authenticated system page aliases serve the expected pages and assistant disables caching', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerSystemRoutes } = require('../../api/system');
  const pass = (_req, _res, next) => next();
  const app = express();
  registerSystemRoutes(app, {
    authUserFromRequest: () => ({ email: 'admin@example.test' }), dataPath: os.tmpdir(),
    oidcAuth: { enabled: true, attachUser: pass, loginRequired: pass, callback: pass },
    packageJson: { name: 'test', version: '1' }, publicPath: path.resolve(__dirname, '../../public'),
    readState: () => ({}), requireAdmin: pass, isAdminAllowed: () => true,
  });
  const admin = await request(app).get('/admin.html').expect(200);
  expect(admin.text).toContain('<html');
  for (const route of ['/assistant', '/assistant.html']) {
    const response = await request(app).get(route).expect(200).expect('Cache-Control', /no-store/);
    expect(response.text).toContain('<html');
  }
});

test('error page uses the selected local branding when no branding store is configured', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerSystemRoutes } = require('../../api/system');
  const app = express(); const pass = (_req, _res, next) => next();
  registerSystemRoutes(app, {
    authUserFromRequest: () => ({}), dataPath: os.tmpdir(), oidcAuth: { attachUser: pass, loginRequired: pass, callback: pass },
    packageJson: { name: 'test', version: '1' }, publicPath: path.resolve(__dirname, '../../public'), requireAdmin: pass,
    readState: () => ({ error_page_branding: 'Demo', brandings: { Demo: { brand_footer: 'Local footer' } } }),
  });
  const response = await request(app).get('/api/error-pages/404').expect(404);
  expect(response.text).toContain('Local footer');
});

test('error page tolerates a selected branding that no longer exists', async () => {
  const express = require('express'); const request = require('supertest');
  const { registerSystemRoutes } = require('../../api/system');
  const app = express(); const pass = (_req, _res, next) => next();
  registerSystemRoutes(app, {
    authUserFromRequest: () => ({}), dataPath: os.tmpdir(), oidcAuth: { attachUser: pass, loginRequired: pass, callback: pass },
    packageJson: { name: 'test', version: '1' }, publicPath: path.resolve(__dirname, '../../public'), requireAdmin: pass,
    readState: () => ({ error_page_branding: 'Missing' }),
  });
  const response = await request(app).get('/api/error-pages/404').expect(404);
  expect(response.text).toContain('SaaShup');
});
