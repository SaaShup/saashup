const { resolveEnrollmentProfile } = require('../lib/enrollment-profile');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');
const express = require('express');
const yauzl = require('yauzl');
const { prepareProject } = require('../lib/project-inspection');

const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const fail = message => Object.assign(new Error(message), { status: 400 });
const storageErrorCodes = new Set(['EACCES', 'EPERM', 'ENOSPC', 'EDQUOT', 'EROFS', 'EIO', 'EMFILE', 'ENFILE']);

function rejectBuildResponse(payload) {
  const detail = typeof payload.detail === 'string' && /^(?:Image (?:build|push) failed\.|Registry authentication failed\.|Repository (?:access failed|is unavailable)\.|Image version v\d+\.\d+\.\d+ already exists\. It will not be overwritten\.|Could not check the existing image version\.|The project needs more information before it can be built\.|A project operation is already in progress\.)$/.test(payload.detail) ? payload.detail : 'Could not build or publish the image.';
  throw new Error(detail);
}

async function extractProject(buffer, destination) {
  const zip = await new Promise((resolve, reject) => yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, file) => error ? reject(fail('Invalid ZIP archive.')) : resolve(file)));
  return new Promise((resolve, reject) => {
    let entries = 0, total = 0, settled = false;
    const names = new Set();
    const files = new Set();
    const abort = error => { if (!settled) { settled = true; zip.close(); reject(error.status || storageErrorCodes.has(error.code) ? error : fail('Invalid ZIP archive.')); } };
    zip.on('error', abort);
    zip.on('end', () => {
      if (settled) return;
      if (!files.size) return abort(fail('The ZIP does not contain any files.'));
      settled = true; resolve({ files: files.size, extractedBytes: total });
    });
    zip.on('entry', async entry => {
      try {
        if (++entries > MAX_ENTRIES) throw fail('ZIP contains too many entries.');
        const name = entry.fileName;
        const parts = name.split('/');
        if (!name || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name) || parts.some(part => part === '..' || part === '.' || part.toLowerCase() === '.git') || name.includes('\0')) throw fail('ZIP contains an unsafe path.');
        const isDirectory = name.endsWith('/');
        const normalized = isDirectory ? name.slice(0, -1) : name;
        if (!normalized || normalized.split('/').some(part => !part)) throw fail('ZIP contains an invalid path.');
        if (names.has(normalized)) throw fail('ZIP contains duplicate paths.');
        names.add(normalized);
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (type && type !== 0o100000 && type !== 0o040000) throw fail('ZIP links and special files are not supported.');
        if ((type === 0o040000) !== isDirectory && type !== 0) throw fail('ZIP contains an invalid file type.');
        total += entry.uncompressedSize;
        if (total > MAX_EXTRACTED_BYTES) throw fail('ZIP exceeds the 200 MB extracted size limit.');
        const target = path.join(destination, ...normalized.split('/'));
        if (isDirectory) await fsp.mkdir(target, { recursive: true, mode: 0o700 });
        else {
          files.add(normalized);
          await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
          const stream = await new Promise((ok, no) => zip.openReadStream(entry, (error, value) => error ? no(error) : ok(value)));
          // Keep the executable status Git needs, without trusting archive permissions.
          const mode = ((entry.externalFileAttributes >>> 16) & 0o111) ? 0o700 : 0o600;
          await pipeline(stream, fs.createWriteStream(target, { flags: 'wx', mode }));
          await fsp.chmod(target, mode);
        }
        if (!settled) zip.readEntry();
      } catch (error) { abort(error); }
    });
    zip.readEntry();
  });
}

function registerProjectUploadRoutes(app, { authorization, publicBaseUrl, webhookBaseUrl = publicBaseUrl, dataPath, publisherSecret = '', publisherUrl = 'http://127.0.0.1:18888', publisherImagePrefix = '127.0.0.1:3003/integration-publisher', uploadLogger = console, getPublisher = () => ({ publisherSecret, publisherUrl, publisherImagePrefix }), fetchImpl = fetch, selectedProfileConfig, guardedCreate, templatesForRequest }) {
  const root = path.join(dataPath, 'project-uploads');
  const raw = express.raw({ type: 'application/zip', limit: MAX_ZIP_BYTES });
  const activeBuilds = new Set();
  const activeReleases = new Set();
  const activeEnrollments = new Set();
  async function configureProjectWebhook(req, name, profile, template) {
    const secret = String(template.registry_webhook_secret || template.dockerhub_webhook_secret || '');
    if (!secret || !webhookBaseUrl) throw new Error('The template webhook is not configured.');
    const { publisherSecret, publisherUrl } = getPublisher();
    const url = `${webhookBaseUrl.replace(/\/+$/, '')}/registry-webhook/${encodeURIComponent(profile)}/${encodeURIComponent(name)}/${encodeURIComponent(secret)}?delay=5s`;
    const response = await fetchImpl(`${publisherUrl}/webhook`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name, version: template.version, url }), signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('Could not configure the Forgejo webhook.');
  }
  function authorizeProjectRequest(req, res) {
    if (!req.authUser?.email) { res.status(401).json({ error: 'Authentication is required.' }); return false; }
    if (req.bearerAuthenticated) {
      if (req.get('origin')) { res.status(403).json({ error: 'Browser origins are not supported for bearer requests.' }); return false; }
      return true;
    }
    if (!publicBaseUrl || req.get('origin') !== publicBaseUrl || req.get('sec-fetch-site') !== 'same-origin') { res.status(403).json({ error: 'Same-origin request required.' }); return false; }
    return true;
  }
  async function saveMetadata(dir, metadata) {
    const temp = path.join(dir, `.metadata-${crypto.randomUUID()}.tmp`);
    try { await fsp.writeFile(temp, JSON.stringify(metadata), { mode: 0o600, flag: 'wx' }); await fsp.rename(temp, path.join(dir, 'metadata.json')); }
    finally { await fsp.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  async function projectForRequest(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!authorizeProjectRequest(req, res)) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(req.params.id)) { res.status(404).json({ error: 'Project upload not found.' }); return null; }
    const dir = path.join(root, req.params.id);
    let metadata;
    try { metadata = JSON.parse(await fsp.readFile(path.join(dir, 'metadata.json'), 'utf8')); }
    catch { res.status(404).json({ error: 'Project upload not found.' }); return null; }
    const owner = crypto.createHash('sha256').update(req.authUser.email.trim().toLowerCase()).digest('hex');
    if (metadata.owner !== owner) { res.status(404).json({ error: 'Project upload not found.' }); return null; }
    return { dir, metadata };
  }
  async function withProject(req, res, handler) {
    const project = await projectForRequest(req, res);
    return project ? handler(project) : undefined;
  }
  app.post('/assistant/projects/upload', authorization.requireProtectedAdmin, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!authorizeProjectRequest(req, res)) return;
    if (!req.is('application/zip')) return res.status(415).json({ error: 'Upload a ZIP file.' });
    if (typeof req.query.name !== 'string' || req.query.name.length > 100 || !/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(req.query.name)) return res.status(400).json({ error: 'Use a lowercase name with letters, numbers, dots, hyphens or underscores between words.' });
    next();
  }, (req, res, next) => raw(req, res, error => {
    if (!error) return next();
    const status = error.type === 'entity.too.large' ? 413 : 400;
    uploadLogger.error(`[project-upload] Failed while reading the request; status=${status}.`);
    return res.status(status).json({ error: status === 413 ? 'ZIP exceeds the 50 MB upload limit.' : 'Unable to read ZIP upload.' });
  }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      uploadLogger.error('[project-upload] Empty ZIP upload; status=400.');
      return res.status(400).json({ error: 'Choose a ZIP file.' });
    }
    let dir, stage = 'storage';
    try {
      await fsp.mkdir(root, { recursive: true, mode: 0o700 });
      for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
        const old = path.join(root, entry.name);
        const stat = await fsp.stat(old);
        if (Date.now() - stat.mtimeMs > MAX_AGE_MS) await fsp.rm(old, { recursive: true, force: true });
      }
      const id = crypto.randomUUID();
      dir = path.join(root, id);
      await fsp.mkdir(dir, { mode: 0o700 });
      const projectDir = path.join(dir, 'project');
      await fsp.mkdir(projectDir, { mode: 0o700 });
      stage = 'extraction';
      const result = await extractProject(req.body, projectDir);
      stage = 'inspection';
      const preparation = await prepareProject(projectDir);
      stage = 'metadata';
      await fsp.writeFile(path.join(dir, 'metadata.json'), JSON.stringify({ name: req.query.name, owner: crypto.createHash('sha256').update(req.authUser.email.trim().toLowerCase()).digest('hex'), createdAt: new Date().toISOString(), preparation }), { mode: 0o600, flag: 'wx' });
      return res.status(201).json({ id, name: req.query.name, ...result, preparation, retentionHours: 24 });
    } catch (error) {
      const code = storageErrorCodes.has(error.code) ? error.code : 'none';
      uploadLogger.error(`[project-upload] Failed during ${stage}; status=${error.status || 500}; code=${code}.`);
      await (dir ? fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve());
      return res.status(error.status || 500).json({ error: error.status ? error.message : 'Unable to store project upload.' });
    }
  });
  app.post('/assistant/projects/:id/repository', authorization.requireProtectedAdmin, async (req, res) => {
    const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
    res.set('Cache-Control', 'no-store');
    if (!authorizeProjectRequest(req, res)) return;
    if (!publisherSecret) return res.status(503).json({ error: 'Publishing is waiting for PaaShup, Forgejo, or the publisher to become available.' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(req.params.id)) return res.status(404).json({ error: 'Project upload not found.' });
    const metadataPath = path.join(root, req.params.id, 'metadata.json');
    let metadata;
    try { metadata = JSON.parse(await fsp.readFile(metadataPath, 'utf8')); }
    catch { return res.status(404).json({ error: 'Project upload not found.' }); }
    const owner = crypto.createHash('sha256').update(req.authUser.email.trim().toLowerCase()).digest('hex');
    if (metadata.owner !== owner) return res.status(404).json({ error: 'Project upload not found.' });
    let resolved;
    if (templatesForRequest && selectedProfileConfig) {
      try { resolved = resolveEnrollmentProfile(selectedProfileConfig, req.body?.profile); }
      catch (error) { return res.status(error.status || 500).json({ error: error.message, code: error.code, ...(error.profiles && { profiles: error.profiles }) }); }
    }
    try {
      const response = await fetchImpl(`${publisherUrl}/repository`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: metadata.name }), signal: AbortSignal.timeout(30000) });
      let payload;
      try { payload = await response.json(); } catch { return res.status(502).json({ error: 'Forgejo returned an invalid response.' }); }
      if (!response.ok) return res.status([400, 409].includes(response.status) ? response.status : 502).json({ error: [400, 409].includes(response.status) ? String(payload.detail || 'Repository request failed.') : 'Could not prepare the Forgejo repository.' });
      if (payload.name !== metadata.name || typeof payload.created !== 'boolean') return res.status(502).json({ error: 'Forgejo returned an invalid response.' });
      metadata.repository = { name: payload.name };
      if (resolved) {
        const templates = await templatesForRequest(req, resolved.name, { ownerOnly: false });
        const template = templates[metadata.name];
        if (template) {
          if (template.image !== `${publisherImagePrefix}/${metadata.name}`) return res.status(409).json({ error: 'An existing template with this name uses a different image.' });
          if (template.status && template.status !== 'ready') return res.status(409).json({ error: 'The existing enrollment is not ready. Check its status before publishing an update.' });
          await configureProjectWebhook(req, metadata.name, resolved.name, template);
          metadata.deployment = { mode: 'update', profile: resolved.name };
        } else metadata.deployment = { mode: 'new', profile: resolved.name };
      }
      await saveMetadata(path.join(root, req.params.id), metadata);
      return res.json({ name: payload.name, created: payload.created, ...(metadata.deployment && { deployment: metadata.deployment }) });
    } catch { return res.status(502).json({ error: 'Could not prepare the Forgejo repository. Please retry.' }); }
  });
  app.post('/assistant/projects/:id/commit', authorization.requireProtectedAdmin, async (req, res) => {
    const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
    res.set('Cache-Control', 'no-store');
    if (!authorizeProjectRequest(req, res)) return;
    if (!publisherSecret) return res.status(503).json({ error: 'Publishing is waiting for PaaShup, Forgejo, or the publisher to become available.' });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(req.params.id)) return res.status(404).json({ error: 'Project upload not found.' });
    const dir = path.join(root, req.params.id);
    const metadataPath = path.join(dir, 'metadata.json');
    let metadata;
    try { metadata = JSON.parse(await fsp.readFile(metadataPath, 'utf8')); }
    catch { return res.status(404).json({ error: 'Project upload not found.' }); }
    const owner = crypto.createHash('sha256').update(req.authUser.email.trim().toLowerCase()).digest('hex');
    if (metadata.owner !== owner) return res.status(404).json({ error: 'Project upload not found.' });
    if (activeBuilds.has(req.params.id) || activeReleases.has(req.params.id) || activeEnrollments.has(req.params.id)) return res.status(409).json({ error: 'A project operation is already in progress.' });
    if (metadata.repository?.name !== metadata.name) return res.status(409).json({ error: 'Prepare the repository before committing the project.' });
    let archive;
    try {
      archive = spawn('tar', ['-C', path.join(dir, 'project'), '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] });
      const completed = new Promise((resolve, reject) => {
        archive.on('error', reject);
        archive.on('close', code => code === 0 ? resolve() : reject(new Error('Could not package project.')));
      });
      completed.catch(() => {});
      const response = await fetchImpl(`${publisherUrl}/commit?name=${encodeURIComponent(metadata.name)}`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/x-tar' }, body: archive.stdout, duplex: 'half', signal: AbortSignal.timeout(120000) });
      if (!response.ok) return res.status(response.status === 409 ? 409 : 502).json({ error: 'Could not commit the project. Please retry.' });
      const payload = await response.json();
      await completed;
      if (payload.name !== metadata.name || !/^[0-9a-f]{40,64}$/.test(payload.commit || '') || typeof payload.changed !== 'boolean') return res.status(502).json({ error: 'Forgejo returned an invalid response.' });
      metadata.commit = payload.commit;
      await saveMetadata(dir, metadata);
      return res.json({ name: payload.name, commit: payload.commit, changed: payload.changed });
    } catch { return res.status(502).json({ error: 'Could not confirm the project commit. Please retry.' }); }
    finally { archive && archive.exitCode === null && archive.kill(); }
  });
  app.post('/assistant/projects/:id/status', authorization.requireProtectedAdmin, async (req, res) => {
    // Observe the lock on both sides of the metadata read. A completed result
    // is not actionable until the background operation has released its lock.
    const before = [activeBuilds.has(req.params.id), activeReleases.has(req.params.id), activeEnrollments.has(req.params.id)];
    return withProject(req, res, ({ metadata }) => {
      let build = metadata.build || null;
      const building = before[0] || activeBuilds.has(req.params.id);
      if (building && build && build.status !== 'running') build = { status: 'running', commit: build.commit };
      else if (build?.status === 'running' && !building) build = { status: 'interrupted', error: 'Build status is unknown after a restart. Check the registry before retrying.' };
      let release = metadata.release || null;
      const releasing = before[1] || activeReleases.has(req.params.id);
      if (releasing && release && release.status !== 'running') release = { status: 'running', commit: release.commit, version: release.version };
      else if (release?.status === 'running' && !releasing) release = { status: 'interrupted', error: 'Release status is unknown after a restart. Retry to check Forgejo.' };
      let enrollment = metadata.enrollment || null;
      const enrolling = before[2] || activeEnrollments.has(req.params.id);
      if (enrolling && enrollment && enrollment.status !== 'running') enrollment = { status: 'running', instance: enrollment.instance };
      else if (enrollment?.status === 'running' && !enrolling) enrollment = { status: 'interrupted', error: 'Enrollment status is unknown after a restart. Check the enrollment page and instance list before trying again.' };
      return res.json({ name: metadata.name, preparation: metadata.preparation, repositoryReady: Boolean(metadata.repository), deployment: metadata.deployment || null, commit: metadata.commit || null, build, release, enrollment });
    });
  });
  app.post('/assistant/projects/:id/enroll', authorization.requireProtectedAdmin, async (req, res) => {
    const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
    let ownsEnrollment = false;
    try {
      return await withProject(req, res, async ({ dir, metadata }) => {
        if (metadata.deployment?.mode === 'update') return res.status(409).json({ error: 'The existing project is updated by its Forgejo webhook; do not create another instance.' });
        if (activeEnrollments.has(req.params.id)) return res.status(409).json({ error: 'Enrollment is already in progress.' });
        const build = metadata.build, release = metadata.release;
        if (build?.status !== 'complete' || release?.status !== 'complete' || release.commit !== metadata.commit || release.version !== build.version || build.commit !== metadata.commit) return res.status(409).json({ error: 'Publish the image and release before enrollment.' });
        if (metadata.enrollment?.status === 'complete' && metadata.enrollment.version === build.version) return res.json(metadata.enrollment);
        if (metadata.enrollment) return res.status(409).json({ error: 'Check the enrollment page and instance list before retrying; enrollment may already have created resources.' });
        if (!selectedProfileConfig || !guardedCreate) return res.status(503).json({ error: 'Project enrollment is unavailable.' });
        const settings = build.settings;
        if (!settings || !Array.isArray(settings.ports) || !Array.isArray(settings.volumes)) return res.status(422).json({ error: 'Image settings are unavailable. Enroll the image manually.' });
        const ports = settings.ports;
        const volumes = settings.volumes;
        if (ports.length !== 1) return res.status(422).json({ error: 'The application port could not be determined. Enroll the image manually with its web port.' });
        let resolved;
        try { resolved = resolveEnrollmentProfile(selectedProfileConfig, req.body?.profile); }
        catch (error) { return res.status(error.status || 500).json({ error: error.message, code: error.code, ...(error.profiles && { profiles: error.profiles }) }); }
        const config = resolved.config;
        const domain = String(config.domain || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
        const instance = metadata.name.replace(/[._]+/g, '-');
        if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(instance) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]+$/i.test(domain)) return res.status(422).json({ error: 'A valid application name and configured domain are required for enrollment.' });
        const image = `${publisherImagePrefix}/${metadata.name}`;
        if (build.image !== `${image}:${build.version}`) return res.status(409).json({ error: 'The published image does not match the release.' });
        const body = { enroll_request: true, profile: resolved.name, image, version: build.version, template_name: metadata.name, instance, dns_name: `${instance}.${domain}`, port_value: String(ports[0]), volume_source: volumes, volume_name: volumes.map((_volume, index) => `${instance}-data${index ? `-${index + 1}` : ''}`), max_instances: '1', traefik: true, wait: true };
        activeEnrollments.add(req.params.id); ownsEnrollment = true;
        metadata.enrollment = { status: 'running', version: build.version, instance, dnsName: body.dns_name };
        await saveMetadata(dir, metadata);
        res.status(202).json(metadata.enrollment);
        void (async () => {
          try {
            const internalReq = Object.create(req);
            internalReq.body = body;
            let statusCode = 200, result;
            const internalRes = { status(code) { statusCode = code; return this; }, json(value) { result = value; return this; } };
            await guardedCreate(internalReq, internalRes);
            if (statusCode !== 200 || result?.status !== 'finished') throw new Error(result?.detail || 'Enrollment or instance creation failed. Check the enrollment page and instance list.');
            metadata.enrollment = { status: 'complete', version: build.version, instance, dnsName: body.dns_name };
            if (templatesForRequest) {
              try {
                const templates = await templatesForRequest(req, resolved.name, { ownerOnly: false });
                if (!templates[metadata.name]) throw new Error('Template not found.');
                await configureProjectWebhook(req, metadata.name, resolved.name, templates[metadata.name]);
                metadata.enrollment.webhook = 'configured';
              } catch { metadata.enrollment.webhook = 'failed'; }
            }
          } catch (error) { metadata.enrollment = { status: 'failed', version: build.version, instance, dnsName: body.dns_name, error: String(error.message || 'Enrollment failed.').slice(0, 500) }; }
          try { await saveMetadata(dir, metadata); } catch { /* Do not retry an uncertain create automatically. */ }
          finally { activeEnrollments.delete(req.params.id); }
        })();
      });
    } catch { ownsEnrollment && activeEnrollments.delete(req.params.id); !res.headersSent && res.status(500).json({ error: 'Could not start enrollment.' }); }
  });
  app.post('/assistant/projects/:id/release', authorization.requireProtectedAdmin, async (req, res) => {
    const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
    let ownsRelease = false;
    try {
      return await withProject(req, res, async ({ dir, metadata }) => {
          if (activeReleases.has(req.params.id)) return res.status(409).json({ error: 'A release is already in progress.' });
          const build = metadata.build;
          if (!publisherSecret) return res.status(503).json({ error: 'Publishing is waiting for PaaShup, Forgejo, or the publisher to become available.' });
          if (build?.status !== 'complete' || build.commit !== metadata.commit || !/^v\d+\.\d+\.\d+$/.test(build.version || '') || build.image !== `${publisherImagePrefix}/${metadata.name}:${build.version}`) return res.status(409).json({ error: 'Build and publish the image before creating a release.' });
          if (metadata.release?.status === 'complete' && metadata.release.commit === build.commit && metadata.release.version === build.version) return res.json(metadata.release);
          activeReleases.add(req.params.id); ownsRelease = true;
          metadata.release = { status: 'running', commit: build.commit, version: build.version };
          await saveMetadata(dir, metadata);
          res.status(202).json(metadata.release);
          void (async () => {
            try {
              let response, payload;
              for (let attempt = 0; attempt < 20; attempt++) {
                response = await fetchImpl(`${publisherUrl}/release`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: metadata.name, commit: build.commit, version: build.version, image: build.image }), signal: AbortSignal.timeout(120000) });
                payload = await response.json();
                if (response.status !== 409 || payload.detail !== 'A project operation is already in progress.' || attempt === 19) break;
                await new Promise(resolve => setTimeout(resolve, 500));
              }
              if (response.ok) {
                if (payload.name !== metadata.name || payload.commit !== build.commit || payload.version !== build.version || payload.image !== build.image || !Number.isInteger(payload.releaseId)) throw new Error('The publisher returned an invalid response.');
                metadata.release = { status: 'complete', commit: build.commit, version: build.version, releaseId: payload.releaseId };
              } else {
                throw new Error(['The version tag points to a different commit.', 'The built image is unavailable in the registry.', 'Could not create the Forgejo release. Retry to check its status.', 'A project operation is already in progress.'].includes(payload.detail) ? payload.detail : 'Could not create the Forgejo release. Please retry.');
              }
            } catch (error) { metadata.release = { status: 'failed', commit: build.commit, version: build.version, error: error.message || 'Could not create the release.' }; }
            try { await saveMetadata(dir, metadata); } catch { /* Retry can verify the release after a storage failure. */ }
            finally { activeReleases.delete(req.params.id); }
          })();
      });
    } catch { ownsRelease && activeReleases.delete(req.params.id); !res.headersSent && res.status(500).json({ error: 'Could not start the release.' }); }
  });
  app.post('/assistant/projects/:id/build', authorization.requireProtectedAdmin, async (req, res) => {
    const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
    let project, ownsBuild = false;
    try {
      project = await projectForRequest(req, res);
      if (project === null) return;
      if (activeBuilds.has(req.params.id) || activeReleases.has(req.params.id) || activeEnrollments.has(req.params.id)) return res.status(409).json({ error: 'A project operation is already in progress.' });
      activeBuilds.add(req.params.id);
      ownsBuild = true;
      if (!publisherSecret) { activeBuilds.delete(req.params.id); return res.status(503).json({ error: 'Publishing is waiting for PaaShup, Forgejo, or the publisher to become available.' }); }
      const { dir, metadata } = project;
      if (metadata.preparation?.status === 'needs_information') { activeBuilds.delete(req.params.id); return res.status(422).json({ error: 'This project needs more information before it can be built.' }); }
      if (metadata.repository?.name !== metadata.name || !/^[0-9a-f]{40,64}$/.test(metadata.commit || '')) { activeBuilds.delete(req.params.id); return res.status(409).json({ error: 'Commit the project before building.' }); }
      if (metadata.build?.status === 'complete' && metadata.build.commit === metadata.commit) { activeBuilds.delete(req.params.id); return res.json(metadata.build); }
      if (metadata.build?.status === 'running') { activeBuilds.delete(req.params.id); return res.status(409).json({ error: 'The previous build status is unknown after a restart. Check the registry before retrying.' }); }
      metadata.build = { status: 'running', commit: metadata.commit };
      await saveMetadata(dir, metadata);
      res.status(202).json(metadata.build);
      void (async () => {
        try {
          let response, payload;
          for (let attempt = 0; attempt < 20; attempt++) {
            response = await fetchImpl(`${publisherUrl}/build`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: metadata.name, commit: metadata.commit }), signal: AbortSignal.timeout(900000) });
            payload = await response.json();
            if (response.status !== 409 || payload.detail !== 'A project operation is already in progress.' || attempt === 19) break;
            await new Promise(resolve => setTimeout(resolve, 500));
          }
          response.ok || rejectBuildResponse(payload);
          if (payload.name !== metadata.name || payload.commit !== metadata.commit || !/^v\d+\.\d+\.\d+$/.test(payload.version || '') || payload.image !== `${publisherImagePrefix}/${metadata.name}:${payload.version}`) throw new Error('The publisher returned an invalid response.');
          const settings = payload.settings;
          if (!settings || !Array.isArray(settings.ports) || settings.ports.length > 32 || settings.ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535) || !Array.isArray(settings.volumes) || settings.volumes.length > 20 || settings.volumes.some(value => typeof value !== 'string' || value.length > 512 || !value.startsWith('/') || value === '/' || path.posix.normalize(value) !== value || value.includes('\0'))) throw new Error('The publisher returned invalid image settings.');
          metadata.build = { status: 'complete', commit: payload.commit, version: payload.version, image: payload.image, settings }; 
        } catch (error) { metadata.build = { status: 'failed', commit: metadata.commit, error: error.message || 'Could not build or publish the image.' }; }
        try { await saveMetadata(dir, metadata); } catch { /* A restart or storage failure leaves the result unknown. */ }
        finally { activeBuilds.delete(req.params.id); }
      })();
    } catch { ownsBuild && activeBuilds.delete(req.params.id); !res.headersSent && res.status(500).json({ error: 'Could not start the build.' }); }
  });
}
module.exports = { registerProjectUploadRoutes, extractProject, MAX_ZIP_BYTES };
