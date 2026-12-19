const express = require('express');
const request = require('supertest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerProjectUploadRoutes, extractProject, MAX_ZIP_BYTES } = require('../../api/project-upload');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(entries) {
  const local = [], central = []; let offset = 0;
  for (const [name, content, mode = 0o100644] of entries) {
    const n = Buffer.from(name), data = Buffer.from(content), crc = crc32(data);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt32LE(crc, 14); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(n.length, 26);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x0314, 4); record.writeUInt16LE(20, 6); record.writeUInt32LE(crc, 16); record.writeUInt32LE(data.length, 20); record.writeUInt32LE(data.length, 24); record.writeUInt16LE(n.length, 28); record.writeUInt32LE((mode << 16) >>> 0, 38); record.writeUInt32LE(offset, 42);
    local.push(header, n, data); central.push(record, n); offset += header.length + n.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

test('keeps ZIP executable files executable in the committed repository', async () => {
  const { spawn, execFileSync } = require('node:child_process');
  const { receiveProject } = require('../../scripts/publisher-tar.cjs');
  const { commitProject } = require('../../scripts/publisher-commit.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-git-mode-'));
  try {
    const source = path.join(root, 'source'), received = path.join(root, 'received'), remote = path.join(root, 'remote.git');
    fs.mkdirSync(source); fs.mkdirSync(received);
    await extractProject(zip([['gradlew', '#!/bin/sh\n', 0o100755], ['plain.txt', 'data', 0o100644]]), source);
    const archive = spawn('tar', ['-C', source, '-cf', '-', '.']);
    const archiveDone = new Promise((resolve, reject) => {
      archive.on('error', reject);
      archive.on('close', code => code === 0 ? resolve() : reject(new Error('tar failed')));
    });
    await Promise.all([receiveProject(archive.stdout, received), archiveDone]);
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    await commitProject({ source: received, name: 'my-app', token: 'test', remoteUrl: remote, fetchImpl: async () => ({ ok: true, json: async () => ({ private: true, has_actions: false, permissions: { push: true }, empty: true }) }) });
    const tree = execFileSync('git', ['--git-dir', remote, 'ls-tree', 'main'], { encoding: 'utf8' });
    expect(tree).toMatch(/^100755 blob [a-f0-9]+\s+gradlew$/m);
    expect(tree).toMatch(/^100644 blob [a-f0-9]+\s+plain\.txt$/m);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('archive extraction fails safely when reading a ZIP entry fails', async () => {
  const { EventEmitter } = require('node:events');
  const yauzl = require('yauzl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-archive-error-'));
  const fakeZip = new EventEmitter();
  fakeZip.close = vi.fn();
  fakeZip.readEntry = () => queueMicrotask(() => fakeZip.emit('entry', { fileName: 'file.txt', externalFileAttributes: 0, uncompressedSize: 1 }));
  fakeZip.openReadStream = (_entry, callback) => callback(new Error('private disk detail'));
  const fromBuffer = vi.spyOn(yauzl, 'fromBuffer').mockImplementation((_buffer, _options, callback) => callback(null, fakeZip));
  try {
    await expect(extractProject(Buffer.from('zip'), dir)).rejects.toMatchObject({ status: 400, message: 'Invalid ZIP archive.' });
    expect(fakeZip.close).toHaveBeenCalledOnce();
  } finally { fromBuffer.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archive extraction ignores later events after the archive is aborted', async () => {
  const { EventEmitter } = require('node:events');
  const yauzl = require('yauzl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-archive-abort-'));
  const fakeZip = new EventEmitter(); fakeZip.close = vi.fn();
  fakeZip.readEntry = () => queueMicrotask(() => { fakeZip.emit('error', new Error('corrupt')); fakeZip.emit('error', new Error('later')); fakeZip.emit('end'); });
  const fromBuffer = vi.spyOn(yauzl, 'fromBuffer').mockImplementation((_buffer, _options, callback) => callback(null, fakeZip));
  try {
    await expect(extractProject(Buffer.from('zip'), dir)).rejects.toMatchObject({ status: 400, message: 'Invalid ZIP archive.' });
    expect(fakeZip.close).toHaveBeenCalledOnce();
  } finally { fromBuffer.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archive extraction does not advance to another entry after an in-flight ZIP error', async () => {
  const { EventEmitter } = require('node:events'); const { PassThrough } = require('node:stream');
  const yauzl = require('yauzl'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-archive-stream-'));
  const fakeZip = new EventEmitter(); fakeZip.close = vi.fn();
  fakeZip.readEntry = vi.fn(() => queueMicrotask(() => fakeZip.emit('entry', { fileName: 'file.txt', externalFileAttributes: 0, uncompressedSize: 1 })));
  const stream = new PassThrough();
  fakeZip.openReadStream = (_entry, callback) => { callback(null, stream); queueMicrotask(() => { fakeZip.emit('error', new Error('corrupt')); stream.end('x'); }); };
  const fromBuffer = vi.spyOn(yauzl, 'fromBuffer').mockImplementation((_buffer, _options, callback) => callback(null, fakeZip));
  try {
    await expect(extractProject(Buffer.from('zip'), dir)).rejects.toMatchObject({ status: 400, message: 'Invalid ZIP archive.' });
    if (!stream.readableEnded) await new Promise(resolve => stream.once('end', resolve));
    await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'file.txt'))).toBe(true));
    expect(fakeZip.readEntry).toHaveBeenCalledOnce();
  } finally { fromBuffer.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('archive extraction stops after an error during directory creation', async () => {
  const { EventEmitter } = require('node:events');
  const yauzl = require('yauzl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-archive-directory-'));
  const fakeZip = new EventEmitter(); fakeZip.close = vi.fn();
  fakeZip.readEntry = vi.fn(() => queueMicrotask(() => fakeZip.emit('entry', { fileName: 'folder/', externalFileAttributes: 0, uncompressedSize: 0 })));
  const fromBuffer = vi.spyOn(yauzl, 'fromBuffer').mockImplementation((_buffer, _options, callback) => callback(null, fakeZip));
  let release, entered;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const mkdir = vi.spyOn(fs.promises, 'mkdir').mockImplementation(async () => { entered(); await pending; });
  try {
    const result = extractProject(Buffer.from('zip'), dir);
    const rejection = expect(result).rejects.toMatchObject({ status: 400, message: 'Invalid ZIP archive.' });
    await started;
    fakeZip.emit('error', new Error('corrupt'));
    release();
    await rejection;
    await new Promise(resolve => setImmediate(resolve));
    expect(fakeZip.readEntry).toHaveBeenCalledOnce();
  } finally { mkdir.mockRestore(); fromBuffer.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
});

describe('project ZIP upload', () => {
  let app, dir, fetchImpl, guardedCreate, uploadLogger;
  const valid = () => zip([['Dockerfile', 'FROM scratch'], ['.dockerignore', 'node_modules'], ['asset.bin', Buffer.from([0, 255, 1])]]);
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-upload-test-'));
    app = express();
    app.use((req, _res, next) => { if (req.get('x-user')) req.authUser = { email: req.get('x-email') || 'admin@example.com' }; next(); });
    fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ name: 'my-project', created: true }) });
    uploadLogger = { error: vi.fn() };
    guardedCreate = vi.fn(async (_req, res) => res.status(200).json({ status: 'finished' }));
    registerProjectUploadRoutes(app, { dataPath: dir, uploadLogger, selectedProfileConfig: () => ({ domain: 'example.test', profiles: { primary: { saashup_visible: true, domain: 'example.test' } } }), guardedCreate, publisherSecret: 'internal-secret', publisherUrl: 'http://publisher.internal:18888', fetchImpl, publicBaseUrl: 'https://app.example', authorization: { requireProtectedAdmin: (req, res, next) => req.get('x-user') === 'admin' ? next() : res.sendStatus(403) } });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const upload = () => request(app).post('/assistant/projects/upload?name=my-project').set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/zip');
  async function preparedProject() {
    const uploaded = await upload().send(valid()).expect(201);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    metadata.repository = { name: metadata.name }; metadata.commit = 'a'.repeat(40);
    const post = suffix => request(app).post(`/assistant/projects/${uploaded.body.id}${suffix}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    const save = () => fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    save();
    return { id: uploaded.body.id, metadata, metadataPath, post, save };
  }
  function catalogApp(templatesForRequest, profiles = { primary: { saashup_visible: true, domain: 'example.test' } }, selectedProfileConfig = ({ profile } = {}) => ({ profiles, ...profiles[profile] })) {
    const catalog = express();
    catalog.use(express.json());
    catalog.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; next(); });
    registerProjectUploadRoutes(catalog, {
      dataPath: dir, publicBaseUrl: 'https://app.example', publisherSecret: 'internal-secret',
      publisherUrl: 'http://publisher.internal:18888', fetchImpl, guardedCreate, templatesForRequest,
      selectedProfileConfig,
      authorization: { requireProtectedAdmin: (_req, _res, next) => next() },
    });
    return (id, suffix) => request(catalog).post(`/assistant/projects/${id}${suffix}`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
  }
  it('requires a profile before creating a repository when several profiles are available', async () => {
    const { id } = await preparedProject();
    const templates = vi.fn();
    const post = catalogApp(templates, { first: { saashup_visible: true }, second: { saashup_visible: true } });
    expect((await post(id, '/repository').send({}).expect(400)).body).toMatchObject({ code: 'enrollment_profile_required', profiles: ['first', 'second'] });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(templates).not.toHaveBeenCalled();
  });
  it('records a new deployment when the project is absent from the template catalog', async () => {
    const { id, metadataPath } = await preparedProject();
    const templates = vi.fn().mockResolvedValue({});
    const post = catalogApp(templates);
    const response = await post(id, '/repository').send({}).expect(200);
    expect(response.body.deployment).toEqual({ mode: 'new', profile: 'primary' });
    expect(JSON.parse(fs.readFileSync(metadataPath)).deployment).toEqual(response.body.deployment);
    expect(templates).toHaveBeenCalledWith(expect.anything(), 'primary', { ownerOnly: false });
  });
  it('rejects a matching template that points to a different image', async () => {
    const { id } = await preparedProject();
    const post = catalogApp(vi.fn().mockResolvedValue({ 'my-project': { image: 'other/image' } }));
    expect((await post(id, '/repository').send({}).expect(409)).body.error).toContain('different image');
  });
  it('uses the legacy webhook secret and refuses a template without a secret', async () => {
    const { id } = await preparedProject();
    const template = { image: '127.0.0.1:3003/integration-publisher/my-project', version: 'v1.0.0', dockerhub_webhook_secret: 'legacy' };
    const post = catalogApp(vi.fn().mockResolvedValue({ 'my-project': template }));
    await post(id, '/repository').send({}).expect(200);
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).url).toContain('/my-project/legacy?');
    delete template.dockerhub_webhook_secret;
    await post(id, '/repository').send({}).expect(502);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it('reports a storage error before creating an upload directory', async () => {
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(Object.assign(new Error('disk error'), { code: 'EIO' }));
    try { expect((await upload().send(valid()).expect(500)).body.error).toBe('Unable to store project upload.'); }
    finally { mkdir.mockRestore(); }
  });
  it('rejects commit responses without a commit hash after the archive has finished', async () => {
    const { metadata, post } = await preparedProject();
    fetchImpl.mockImplementationOnce(async (_url, options) => {
      for await (const _chunk of options.body) { /* consume archive */ }
      await new Promise(resolve => setTimeout(resolve, 50));
      return { ok: true, json: async () => ({ name: metadata.name, changed: true }) };
    });
    expect((await post('/commit').expect(502)).body.error).toBe('Forgejo returned an invalid response.');
  });
  it('rejects releases without a version and records a successful release', async () => {
    const { metadata, post, save } = await preparedProject();
    metadata.build = { status: 'complete', commit: metadata.commit }; save();
    await post('/release').expect(409);
    const version = 'v1.0.0', image = `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`;
    metadata.build = { status: 'complete', commit: metadata.commit, version, image }; save();
    fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: metadata.commit, version, image, releaseId: 7 }) });
    await post('/release').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.release).toMatchObject({ status: 'complete', releaseId: 7 }));
  });
  it('reports an unexpected profile configuration failure during enrollment', async () => {
    const { id, metadata, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    const post = catalogApp(vi.fn(), undefined, () => { throw new Error('Profile configuration unavailable'); });
    expect((await post(id, '/enroll').send({}).expect(500)).body.error).toBe('Profile configuration unavailable');
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it.each([
    ['configured', { 'my-project': { version: 'v1.0.0', registry_webhook_secret: 'secret' } }, true],
    ['failed when the template is missing', {}, false],
    ['failed when the webhook request fails', { 'my-project': { version: 'v1.0.0', registry_webhook_secret: 'secret' } }, false],
  ])('records webhook status after enrollment: %s', async (scenario, catalog, succeeds) => {
    const { id, metadata, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    const templates = vi.fn().mockResolvedValue(catalog);
    if (scenario.includes('request fails')) fetchImpl.mockResolvedValueOnce({ ok: false });
    const post = catalogApp(templates);
    await post(id, '/enroll').send({}).expect(202);
    await vi.waitFor(async () => expect((await post(id, '/status').send({})).body.enrollment).toMatchObject({ status: 'complete', webhook: succeeds ? 'configured' : 'failed' }));
    expect(guardedCreate).toHaveBeenCalledOnce();
    if (catalog['my-project']) {
      expect(fetchImpl).toHaveBeenCalledWith('http://publisher.internal:18888/webhook', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'my-project', version, url: 'https://app.example/registry-webhook/primary/my-project/secret?delay=5s' }) }));
    } else expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('stores validated text and binary files privately', async () => {
    const res = await upload().send(valid()).expect(201);
    const root = path.join(dir, 'project-uploads', res.body.id);
    expect(fs.readFileSync(path.join(root, 'project', 'asset.bin'))).toEqual(Buffer.from([0, 255, 1]));
    expect(fs.statSync(path.join(root, 'metadata.json')).mode & 0o777).toBe(0o600);
    expect(res.body).toMatchObject({ name: 'my-project', files: 3, retentionHours: 24 });
  });
  it('preserves executable status but strips archive permissions on uploaded files', async () => {
    const result = await upload().send(zip([
      ['Dockerfile', 'FROM scratch'],
      ['.dockerignore', ''],
      ['entrypoint.sh', '#!/bin/sh\n', 0o106755],
      ['gradlew', '#!/bin/sh\n', 0o100010],
      ['readme.txt', 'text', 0o106666],
    ])).expect(201);
    const project = path.join(dir, 'project-uploads', result.body.id, 'project');
    expect(fs.statSync(path.join(project, 'entrypoint.sh')).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(project, 'gradlew')).mode & 0o7777).toBe(0o700);
    expect(fs.statSync(path.join(project, 'readme.txt')).mode & 0o7777).toBe(0o600);
  });
  it('creates directory entries and rejects archives with no files', async () => {
    const result = await upload().send(zip([['web/', '', 0o040755], ['web/index.html', '<h1>Hello</h1>']])).expect(201);
    expect(result.body.files).toBe(1);
    const empty = await upload().send(zip([['empty/', '', 0o040755]])).expect(400);
    expect(empty.body.error).toContain('does not contain any files');
  });
  it('reports a storage failure safely before a project directory is created', async () => {
    const mkdir = vi.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(new Error('private storage detail'));
    try {
      const response = await upload().send(valid()).expect(500);
      expect(response.body.error).toBe('Unable to store project upload.');
      expect(uploadLogger.error).toHaveBeenCalledWith('[project-upload] Failed during storage; status=500; code=none.');
      expect(JSON.stringify(uploadLogger.error.mock.calls)).not.toContain('private storage detail');
    } finally { mkdir.mockRestore(); }
  });
  it('reports extraction storage errors without exposing private error details', async () => {
    const chmod = vi.spyOn(fs.promises, 'chmod').mockRejectedValueOnce(Object.assign(new Error('private storage path'), { code: 'ENOSPC' }));
    try {
      expect((await upload().send(valid()).expect(500)).body.error).toBe('Unable to store project upload.');
      expect(uploadLogger.error).toHaveBeenCalledWith('[project-upload] Failed during extraction; status=500; code=ENOSPC.');
      expect(JSON.stringify(uploadLogger.error.mock.calls)).not.toContain('private storage path');
    } finally { chmod.mockRestore(); }
  });
  it('unwraps a single folder and prepares a Node.js project without Docker files', async () => {
    const res = await upload().send(zip([['download/package.json', JSON.stringify({ scripts: { start: 'node server.js' } })], ['download/server.js', 'console.log(1)']])).expect(201);
    expect(res.body.preparation).toMatchObject({ unwrapped: true, generatedDockerfile: true, generatedDockerignore: true, status: 'needs_review' });
    const project = path.join(dir, 'project-uploads', res.body.id, 'project');
    expect(fs.readFileSync(path.join(project, 'Dockerfile'), 'utf8')).toContain('CMD ["npm", "start"]');
    expect(fs.readFileSync(path.join(project, '.dockerignore'), 'utf8')).toContain('.env');
    expect(fs.existsSync(path.join(project, 'package.json'))).toBe(true);
  });
  it('preserves existing Docker files and creates a missing ignore file', async () => {
    const res = await upload().send(zip([['Dockerfile', 'FROM scratch']])).expect(201);
    expect(res.body.preparation).toMatchObject({ generatedDockerfile: false, generatedDockerignore: true });
    const project = path.join(dir, 'project-uploads', res.body.id, 'project');
    expect(fs.readFileSync(path.join(project, 'Dockerfile'), 'utf8')).toBe('FROM scratch');
  });
  it('generates a static website image and flags unknown or external database projects', async () => {
    const staticSite = await upload().send(zip([['index.html', '<h1>Hello</h1>']])).expect(201);
    expect(staticSite.body.preparation).toMatchObject({ generatedDockerfile: true, status: 'needs_review' });
    const unknown = await upload().send(zip([['app.py', 'print(1)']])).expect(201);
    expect(unknown.body.preparation).toMatchObject({ generatedDockerfile: false, status: 'needs_information' });
    const database = await upload().send(zip([['package.json', JSON.stringify({ scripts: { start: 'node app.js' }, dependencies: { pg: '^8' } })]])).expect(201);
    expect(database.body.preparation).toMatchObject({ generatedDockerfile: false, status: 'needs_information' });
    expect(database.body.preparation.notes.join(' ')).toContain('external database');
  });
  it('prepares recognized Go, Flask and FastAPI applications', async () => {
    const go = await upload().send(zip([['go.mod', 'module example.com/app\ngo 1.24\n'], ['main.go', 'package main\nfunc main() {}']])).expect(201);
    expect(go.body.preparation).toMatchObject({ generatedDockerfile: true, status: 'needs_review' });
    const goDockerfile = fs.readFileSync(path.join(dir, 'project-uploads', go.body.id, 'project', 'Dockerfile'), 'utf8');
    expect(goDockerfile).toContain('FROM golang:1.24-alpine');
    expect(goDockerfile).toContain('go build -o /app/saashup-app .');
    const flask = await upload().send(zip([['requirements.txt', 'Flask==3.1.0'], ['app.py', 'from flask import Flask\napp = Flask(__name__)']])).expect(201);
    expect(flask.body.preparation).toMatchObject({ generatedDockerfile: true, status: 'needs_review' });
    expect(fs.readFileSync(path.join(dir, 'project-uploads', flask.body.id, 'project', 'Dockerfile'), 'utf8')).toContain('"flask", "--app", "app"');
    const fastapi = await upload().send(zip([['requirements.txt', 'fastapi\nuvicorn[standard]'], ['main.py', 'from fastapi import FastAPI\napp = FastAPI()']])).expect(201);
    expect(fastapi.body.preparation.generatedDockerfile).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'project-uploads', fastapi.body.id, 'project', 'Dockerfile'), 'utf8')).toContain('"uvicorn", "main:app"');
  });
  it('asks for more information when Go or Python startup is unclear or an external database is detected', async () => {
    const go = await upload().send(zip([['go.mod', 'module example.com/app\ngo 1.24\n'], ['main.go', 'package main']])).expect(201);
    expect(go.body.preparation.status).toBe('needs_information');
    const python = await upload().send(zip([['requirements.txt', 'Flask\npsycopg2-binary'], ['app.py', 'app = Flask(__name__)']])).expect(201);
    expect(python.body.preparation.status).toBe('needs_information');
    expect(python.body.preparation.notes.join(' ')).toContain('external database');
  });
  it('prepares the repository for the owning administrator only and stores the result', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const endpoint = `/assistant/projects/${uploaded.body.id}/repository`;
    await request(app).post(endpoint).set('x-user', 'admin').set('x-email', 'other@example.com').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').expect(404);
    await request(app).post(endpoint).set('x-user', 'admin').set('Origin', 'https://evil.example').set('Sec-Fetch-Site', 'same-origin').expect(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    const result = await request(app).post(endpoint).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').send({}).expect(200);
    expect(result.body).toEqual({ name: 'my-project', created: true });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ name: 'my-project' });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://publisher.internal:18888/repository');
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json'), 'utf8'));
    expect(stored.repository).toEqual({ name: 'my-project' });
    expect(JSON.stringify(result.body)).not.toContain('internal-secret');
  });
  it('configures a webhook before building updates and prevents duplicate enrollment', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const isolated = express(); isolated.use(express.json());
    isolated.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; next(); });
    const templatesForRequest = vi.fn().mockResolvedValue({ 'my-project': { image: '127.0.0.1:3003/integration-publisher/my-project', version: 'v1.0.0', registry_webhook_secret: 'private-secret' } });
    registerProjectUploadRoutes(isolated, { dataPath: dir, publicBaseUrl: 'https://app.example', selectedProfileConfig: () => ({ profiles: { primary: { saashup_visible: true, domain: 'example.test' } } }), templatesForRequest, guardedCreate, publisherSecret: 'internal-secret', publisherUrl: 'http://publisher.internal:18888', fetchImpl, authorization: { requireProtectedAdmin: (_req, _res, next) => next() } });
    const post = suffix => request(isolated).post(`/assistant/projects/${uploaded.body.id}/${suffix}`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    const repository = await post('repository').send({ profile: 'primary' }).expect(200);
    expect(repository.body.deployment).toEqual({ mode: 'update', profile: 'primary' });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).url).toBe('https://app.example/registry-webhook/primary/my-project/private-secret?delay=5s');
    expect((await post('status').send({}).expect(200)).body.deployment.mode).toBe('update');
    await post('enroll').send({ profile: 'primary' }).expect(409);
    expect(guardedCreate).not.toHaveBeenCalled();
    expect(JSON.stringify(repository.body)).not.toContain('private-secret');
    templatesForRequest.mockResolvedValueOnce({ 'my-project': { image: '127.0.0.1:3003/integration-publisher/my-project', version: 'v1.0.0', status: 'failed' } });
    await post('repository').send({ profile: 'primary' }).expect(409);
  });
  it('commits only an owned project with a prepared repository and streams its files', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const endpoint = `/assistant/projects/${uploaded.body.id}`;
    const post = suffix => request(app).post(endpoint + suffix).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    await post('/commit').send({}).expect(409);
    await post('/repository').send({}).expect(200);
    await post('/commit').set('x-email', 'other@example.com').send({}).expect(404);
    let bytes = 0;
    fetchImpl.mockImplementationOnce(async (_url, options) => {
      for await (const chunk of options.body) bytes += chunk.length;
      return { ok: true, status: 200, json: async () => ({ name: 'my-project', commit: 'a'.repeat(40), changed: true }) };
    });
    const result = await post('/commit').send({}).expect(200);
    expect(bytes).toBeGreaterThan(0);
    expect(result.body).toEqual({ name: 'my-project', commit: 'a'.repeat(40), changed: true });
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json'), 'utf8'));
    expect(metadata.commit).toBe('a'.repeat(40));
  });
  it('starts a background build for the committed project and exposes its result only to its owner', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const endpoint = `/assistant/projects/${uploaded.body.id}`;
    const post = suffix => request(app).post(endpoint + suffix).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    await post('/repository').send({}).expect(200);
    fetchImpl.mockImplementationOnce(async (_url, options) => {
      for await (const _chunk of options.body) { /* consume archive */ }
      return { ok: true, status: 200, json: async () => ({ name: 'my-project', commit: 'a'.repeat(40), changed: true }) };
    });
    await post('/commit').send({}).expect(200);
    let finish;
    fetchImpl.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await post('/release').send({}).expect(409);
    await post('/build').send({}).expect(202);
    await post('/build').send({}).expect(409);
    await post('/status').set('x-email', 'other@example.com').send({}).expect(404);
    await post('/build').set('x-email', 'other@example.com').send({}).expect(404);
    expect((await post('/status').send({}).expect(200)).body.build.status).toBe('running');
    finish({ ok: true, json: async () => ({ name: 'my-project', commit: 'a'.repeat(40), version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-project:v1.0.0', settings: { ports: [80], volumes: ['/app/data'] } }) });
    await vi.waitFor(async () => expect((await post('/status').send({})).body.build.status).toBe('complete'));
    expect((await post('/build').send({}).expect(200)).body.image).toContain('my-project:v1.0.0');
    let releaseFinish;
    fetchImpl.mockImplementationOnce(() => new Promise(resolve => { releaseFinish = resolve; }));
    await post('/release').send({}).expect(202);
    await post('/release').send({}).expect(409);
    await post('/commit').send({}).expect(409);
    await post('/status').set('x-email', 'other@example.com').send({}).expect(404);
    releaseFinish({ ok: true, json: async () => ({ name: 'my-project', commit: 'a'.repeat(40), version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-project:v1.0.0', releaseId: 7 }) });
    await vi.waitFor(async () => expect((await post('/status').send({})).body.release.status).toBe('complete'));
    expect((await post('/release').send({}).expect(200)).body.releaseId).toBe(7);

  });
  it('enrolls a released image using the normal creation handler and does not create it twice', async () => {
    const uploaded = await upload().send(zip([['Dockerfile', 'FROM nginx:alpine\nEXPOSE 80\n']])).expect(201);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    const commit = 'a'.repeat(40), version = 'v1.0.0';
    metadata.commit = commit;
    metadata.build = { status: 'complete', commit, version, image: `127.0.0.1:3003/integration-publisher/my-project:${version}`, settings: { ports: [80], volumes: ['/app/data'] } };
    metadata.release = { status: 'complete', commit, version, releaseId: 7 };
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    const post = suffix => request(app).post(`/assistant/projects/${uploaded.body.id}${suffix}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    await post('/enroll').send({}).expect(202);
    await vi.waitFor(async () => expect((await post('/status').send({})).body.enrollment.status).toBe('complete'));
    expect(guardedCreate).toHaveBeenCalledTimes(1);
    expect(guardedCreate.mock.calls[0][0].body).toMatchObject({ enroll_request: true, image: '127.0.0.1:3003/integration-publisher/my-project', version, instance: 'my-project', dns_name: 'my-project.example.test', port_value: '80', volume_source: ['/app/data'], volume_name: ['my-project-data'], wait: true });
    await post('/enroll').send({}).expect(200);
    expect(guardedCreate).toHaveBeenCalledTimes(1);
    await post('/enroll').set('x-email', 'other@example.com').send({}).expect(404);
  });
  it('requires a profile for ZIP enrollment when several are available', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const file = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(file));
    const commit = 'a'.repeat(40), version = 'v1.0.0';
    metadata.commit = commit;
    metadata.build = { status: 'complete', commit, version, image: `127.0.0.1:3003/integration-publisher/my-project:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit, version, releaseId: 7 };
    fs.writeFileSync(file, JSON.stringify(metadata));
    const profiles = { first: { saashup_visible: true, domain: 'first.test' }, second: { saashup_visible: true, domain: 'second.test' } };
    const separate = express(); separate.use(express.json());
    separate.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; next(); });
    registerProjectUploadRoutes(separate, { dataPath: dir, publicBaseUrl: 'https://app.example', selectedProfileConfig: ({ profile } = {}) => ({ profiles, ...profiles[profile] }), guardedCreate, publisherSecret: 'internal-secret', authorization: { requireProtectedAdmin: (_req, _res, next) => next() } });
    const post = () => request(separate).post(`/assistant/projects/${uploaded.body.id}/enroll`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    expect((await post().send({}).expect(400)).body).toMatchObject({ code: 'enrollment_profile_required', profiles: ['first', 'second'] });
    await post().send({ profile: 'second' }).expect(202);
    await vi.waitFor(() => expect(guardedCreate).toHaveBeenCalled());
    expect(guardedCreate.mock.calls.at(-1)[0].body).toMatchObject({ profile: 'second', dns_name: 'my-project.second.test' });
  });
  it('rejects invalid publisher image settings and permits a safe build retry', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    metadata.repository = { name: metadata.name };
    metadata.commit = 'a'.repeat(40);
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    const post = suffix => request(app).post(`/assistant/projects/${uploaded.body.id}${suffix}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    const build = { name: metadata.name, commit: metadata.commit, version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-project:v1.0.0' };
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ ...build, settings: { ports: [80], volumes: ['/app/../etc'] } }) });
    await post('/build').send({}).expect(202);
    await vi.waitFor(async () => expect((await post('/status').send({})).body.build).toMatchObject({ status: 'failed', error: 'The publisher returned invalid image settings.' }));
    await post('/release').send({}).expect(409);
    expect(guardedCreate).not.toHaveBeenCalled();
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ ...build, settings: { ports: [80], volumes: ['/app/data'] } }) });
    await post('/build').send({}).expect(202);
    await vi.waitFor(async () => expect((await post('/status').send({})).body.build.status).toBe('complete'));
  });
  it('records a failed release without exposing publisher errors or enrolling the image', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    metadata.commit = 'a'.repeat(40);
    metadata.build = { status: 'complete', commit: metadata.commit, version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-project:v1.0.0', settings: { ports: [80], volumes: [] } };
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    const post = suffix => request(app).post(`/assistant/projects/${uploaded.body.id}${suffix}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ detail: 'private publisher credential' }) });
    await post('/release').send({}).expect(202);
    await vi.waitFor(async () => {
      const release = (await post('/status').send({})).body.release;
      expect(release).toMatchObject({ status: 'failed', error: 'Could not create the Forgejo release. Please retry.' });
      expect(JSON.stringify(release)).not.toContain('private publisher credential');
    });
    await post('/enroll').send({}).expect(409);
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it('reports interrupted operations and does not retry an uncertain enrollment', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    metadata.commit = 'a'.repeat(40);
    metadata.build = { status: 'running', commit: metadata.commit };
    metadata.release = { status: 'running' };
    metadata.enrollment = { status: 'running' };
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    const post = suffix => request(app).post(`/assistant/projects/${uploaded.body.id}${suffix}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    const status = (await post('/status').send({}).expect(200)).body;
    expect(status.build).toMatchObject({ status: 'interrupted', error: expect.stringContaining('registry') });
    expect(status.release).toMatchObject({ status: 'interrupted', error: expect.stringContaining('Forgejo') });
    expect(status.enrollment).toMatchObject({ status: 'interrupted', error: expect.stringContaining('instance list') });
    metadata.build = { status: 'complete', commit: metadata.commit, version: 'v1.0.0' };
    metadata.release = { status: 'complete', commit: metadata.commit, version: 'v1.0.0' };
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    await post('/enroll').send({}).expect(409);
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it('refuses enrollment when the release or port is missing', async () => {
    const uploaded = await upload().send(valid()).expect(201);
    const post = () => request(app).post(`/assistant/projects/${uploaded.body.id}/enroll`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    await post().send({}).expect(409);
    const metadataPath = path.join(dir, 'project-uploads', uploaded.body.id, 'metadata.json');
    const metadata = JSON.parse(fs.readFileSync(metadataPath));
    metadata.commit = 'a'.repeat(40);
    metadata.build = { status: 'complete', commit: metadata.commit, version: 'v1.0.0', image: '127.0.0.1:3003/integration-publisher/my-project:v1.0.0', settings: { ports: [], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version: 'v1.0.0' };
    fs.writeFileSync(metadataPath, JSON.stringify(metadata));
    await post().send({}).expect(422);
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it('requires an administrator and a same-origin browser request', async () => {
    await request(app).post('/assistant/projects/upload?name=a').set('Content-Type', 'application/zip').send(valid()).expect(403);
    await upload().set('Origin', 'https://evil.example').send(valid()).expect(403);
  });
  it('rejects invalid archives, paths, links, empty archives and oversized uploads', async () => {
    await upload().send(Buffer.from('not a zip')).expect(400);
    await upload().send(zip([['../outside', 'x']])).expect(400);
    await upload().send(zip([['link', '/etc/passwd', 0o120777]])).expect(400);
    await upload().send(zip([])).expect(400);
    await upload().send(Buffer.alloc(MAX_ZIP_BYTES + 1)).expect(413);
    expect(fs.readdirSync(path.join(dir, 'project-uploads'))).toEqual([]);
  });
  it('rejects duplicate paths, unsupported file types and excessive ZIP entries', async () => {
    for (const archive of [
      zip([['same', 'a'], ['same', 'b']]),
      zip([['.git/config', 'private']]),
      zip([['folder//', '', 0o040755]]),
      zip([['file', 'x', 0o040755]]),
      zip(Array.from({ length: 5001 }, (_, index) => [`file-${index}`, ''])),
    ]) await upload().send(archive).expect(400);
    expect(fs.readdirSync(path.join(dir, 'project-uploads'))).toEqual([]);
  });
  it('rejects a ZIP whose declared extracted size exceeds the limit', async () => {
    const archive = zip([['huge', 'x']]);
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(200 * 1024 * 1024 + 1, central + 20);
    archive.writeUInt32LE(200 * 1024 * 1024 + 1, central + 24);
    const response = await upload().send(archive).expect(400);
    expect(response.body.error).toContain('200 MB');
  });
  it('keeps archive errors safe if cleanup of the temporary project fails', async () => {
    const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('private storage error'));
    try {
      const response = await upload().send(Buffer.from('not a zip')).expect(400);
      expect(response.body.error).toBe('Invalid ZIP archive.');
      expect(remove).toHaveBeenCalled();
    } finally { remove.mockRestore(); }
  });
  it('validates upload content type, name, empty body and project IDs', async () => {
    await upload().set('Content-Type', 'text/plain').send('test').expect(415);
    await request(app).post('/assistant/projects/upload?name=Bad').set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/zip').send(valid()).expect(400);
    await upload().send(Buffer.alloc(0)).expect(400);
    expect((await upload().set('Content-Encoding', 'unsupported').send(valid()).expect(400)).body.error).toBe('Unable to read ZIP upload.');
    for (const endpoint of ['status', 'repository', 'commit', 'build', 'release', 'enroll']) {
      await request(app).post(`/assistant/projects/invalid/${endpoint}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').expect(404);
      await request(app).post(`/assistant/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/${endpoint}`).set('x-user', 'admin').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').expect(404);
    }
  });
  it('requires a browser session and configured publisher for project operations', async () => {
    const isolated = express();
    isolated.use((req, _res, next) => {
      if (req.get('x-session')) req.authUser = { email: 'admin@example.com' };
      if (req.get('x-bearer')) req.bearerAuthenticated = true;
      next();
    });
    registerProjectUploadRoutes(isolated, { dataPath: dir, publicBaseUrl: 'https://app.example', authorization: { requireProtectedAdmin: (_req, _res, next) => next() } });
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    for (const endpoint of ['status', 'repository', 'commit', 'build', 'release', 'enroll']) {
      const call = () => request(isolated).post(`/assistant/projects/${id}/${endpoint}`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
      await call().expect(401);
      await call().set('x-session', 'yes').set('x-bearer', 'yes').expect(403);
      await call().set('x-session', 'yes').set('Origin', 'https://evil.example').expect(403);
      if (['repository', 'commit'].includes(endpoint)) await call().set('x-session', 'yes').expect(503);
      else await call().set('x-session', 'yes').expect(404);
    }
    const uploadCall = () => request(isolated).post('/assistant/projects/upload?name=demo').set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').set('Content-Type', 'application/zip');
    await uploadCall().send(valid()).expect(401);
    await uploadCall().set('x-session', 'yes').set('x-bearer', 'yes').send(valid()).expect(403);
    const bearerUpload = await request(isolated).post('/assistant/projects/upload?name=demo').set('x-session', 'yes').set('x-bearer', 'yes').set('Content-Type', 'application/zip').send(valid()).expect(201);
    await request(isolated).post(`/assistant/projects/${bearerUpload.body.id}/status`).set('x-session', 'yes').set('x-bearer', 'yes').expect(200);
  });
  it('expires old uploads without deleting recent or unrelated directories', async () => {
    const root = path.join(dir, 'project-uploads'); fs.mkdirSync(root);
    const old = path.join(root, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const recent = path.join(root, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    const unrelated = path.join(root, 'other');
    for (const entry of [old, recent, unrelated]) fs.mkdirSync(entry);
    const expired = new Date(Date.now() - 25 * 60 * 60 * 1000); fs.utimesSync(old, expired, expired);
    await upload().send(valid()).expect(201);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(recent)).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });
  it('rejects unavailable, malformed and unsuccessful repository responses', async () => {
    const { post } = await preparedProject();
    fetchImpl.mockRejectedValueOnce(new Error('private network error'));
    expect((await post('/repository').expect(502)).body.error).toContain('Please retry');
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => { throw new Error('bad json'); } });
    expect((await post('/repository').expect(502)).body.error).toContain('invalid response');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ detail: 'Repository is read-only.' }) });
    expect((await post('/repository').expect(409)).body.error).toBe('Repository is read-only.');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({}) });
    expect((await post('/repository').expect(400)).body.error).toBe('Repository request failed.');
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ detail: 'private' }) });
    expect((await post('/repository').expect(502)).body.error).not.toContain('private');
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ name: 'other', created: true }) });
    await post('/repository').expect(502);
  });
  it('reports the build as running until failed-result cleanup releases its lock', async () => {
    const { post } = await preparedProject();
    let finishBuild, finishCleanup, cleanupStarted;
    const buildResponse = new Promise(resolve => { finishBuild = resolve; });
    const cleanupWait = new Promise(resolve => { finishCleanup = resolve; });
    const cleanupReached = new Promise(resolve => { cleanupStarted = resolve; });
    fetchImpl.mockReturnValueOnce(buildResponse);
    await post('/build').expect(202);
    const unlink = vi.spyOn(fs.promises, 'unlink');
    unlink.mockImplementationOnce(async () => { cleanupStarted(); await cleanupWait; });
    try {
      finishBuild({ ok: false, status: 500, json: async () => ({}) });
      await cleanupReached;
      expect((await post('/status').expect(200)).body.build.status).toBe('running');
      await post('/build').expect(409);
      finishCleanup();
      await vi.waitFor(async () => expect((await post('/status').expect(200)).body.build.status).toBe('failed'));
      fetchImpl.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
      await post('/build').expect(202);
      await vi.waitFor(async () => expect((await post('/status').expect(200)).body.build.status).toBe('failed'));
    } finally { finishCleanup(); unlink.mockRestore(); }
  });
  it('records safe build failures when the publisher rejects a build or returns invalid data', async () => {
    const { metadata, post } = await preparedProject();
    for (const [response, expected] of [
      [{ ok: false, status: 500, json: async () => ({ detail: 'private credential' }) }, 'Could not build or publish the image.'],
      [{ ok: false, status: 400, json: async () => ({ detail: 'Registry authentication failed.' }) }, 'Registry authentication failed.'],
      [{ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: 'wrong' }) }, 'The publisher returned an invalid response.'],
      [{ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: metadata.commit }) }, 'The publisher returned an invalid response.'],
    ]) {
      fetchImpl.mockResolvedValueOnce(response);
      await post('/build').expect(202);
      await vi.waitFor(async () => expect((await post('/status')).body.build).toMatchObject({ status: 'failed', error: expected }));
    }
  });
  it('records a failed enrollment and will not automatically repeat an uncertain creation', async () => {
    const { metadata, post, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    guardedCreate.mockImplementationOnce(async (_req, res) => res.status(500).json({ detail: 'Creation failed' }));
    await post('/enroll').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.enrollment).toMatchObject({ status: 'failed', error: 'Creation failed' }));
    await post('/enroll').expect(409);
    expect(guardedCreate).toHaveBeenCalledOnce();
  });
  it('handles commit failures without marking the project committed', async () => {
    const { metadata, metadataPath, post, save } = await preparedProject();
    delete metadata.commit; save();
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 409 });
    await post('/commit').expect(409);
    fetchImpl.mockRejectedValueOnce(new Error('private network error'));
    const failed = await post('/commit').expect(502);
    expect(failed.body.error).not.toContain('private');
    fetchImpl.mockImplementationOnce(async (_url, options) => {
      for await (const _chunk of options.body) { /* consume archive */ }
      return { ok: true, json: async () => ({ name: metadata.name, commit: 'invalid', changed: true }) };
    });
    await post('/commit').expect(502);
    expect(JSON.parse(fs.readFileSync(metadataPath)).commit).toBeUndefined();
  });
  it('reports uncertainty if metadata cleanup fails after a repository or commit response', async () => {
    const { metadata, post } = await preparedProject();
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    try {
      await post('/repository').expect(502);
      fetchImpl.mockImplementationOnce(async (_url, options) => {
        for await (const _chunk of options.body) { /* consume archive */ }
        return { ok: true, json: async () => ({ name: metadata.name, commit: 'b'.repeat(40), changed: true }) };
      });
      const commit = await post('/commit').expect(502);
      expect(commit.body.error).toContain('Could not confirm');
    } finally { unlink.mockRestore(); }
  });
  it('refuses incomplete builds and persists safe release errors', async () => {
    const { metadata, post, save } = await preparedProject();
    metadata.preparation = { status: 'needs_information' }; save();
    await post('/build').expect(422);
    metadata.preparation = { status: 'needs_review' }; metadata.build = { status: 'running' }; save();
    await post('/build').expect(409);
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } }; save();
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ detail: 'The version tag points to a different commit.' }) });
    await post('/release').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.release).toMatchObject({ status: 'failed', error: 'The version tag points to a different commit.' }));
    fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: 'wrong' }) });
    await post('/release').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.release).toMatchObject({ status: 'failed', error: 'The publisher returned an invalid response.' }));
  });
  it('rejects enrollment when image settings or the published image are invalid', async () => {
    const { metadata, post, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}` };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    expect((await post('/enroll').expect(422)).body.error).toContain('Image settings');
    metadata.build.settings = { ports: [80], volumes: [] }; metadata.build.image = 'registry/foreign:v1.0.0'; save();
    expect((await post('/enroll').expect(409)).body.error).toContain('does not match');
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it('retries temporary publisher contention when building and releasing', async () => {
    const { metadata, post } = await preparedProject();
    const version = 'v1.0.0';
    const image = `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`;
    const busy = { ok: false, status: 409, json: async () => ({ detail: 'A project operation is already in progress.' }) };
    fetchImpl.mockResolvedValueOnce(busy).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: metadata.commit, version, image, settings: { ports: [80], volumes: [] } }) });
    await post('/build').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.build.status).toBe('complete'), { timeout: 5000 });
    fetchImpl.mockResolvedValueOnce(busy).mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: metadata.commit, version, image, releaseId: 7 }) });
    await post('/release').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.release.status).toBe('complete'), { timeout: 5000 });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('reports an error and unlocks the project when operation metadata cannot be saved', async () => {
    const { metadata, post, save } = await preparedProject();
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('disk offline'));
    try {
      expect((await post('/build').expect(500)).body.error).toBe('Could not start the build.');
      const version = 'v1.0.0';
      metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } }; save();
      expect((await post('/release').expect(500)).body.error).toBe('Could not start the release.');
      metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
      expect((await post('/enroll').expect(500)).body.error).toBe('Could not start enrollment.');
      expect(guardedCreate).not.toHaveBeenCalled();
    } finally { rename.mockRestore(); }
  });
  it('does not send a second response if starting a project operation throws after headers', async () => {
    const { id, metadata, save } = await preparedProject();
    const handlers = {};
    registerProjectUploadRoutes({ post: (path, ...args) => { handlers[path] = args.at(-1); } }, { dataPath: dir, publisherSecret: 'internal-secret', publicBaseUrl: 'https://app.example', selectedProfileConfig: () => ({ domain: 'example.test', profiles: { primary: { saashup_visible: true, domain: 'example.test' } } }), guardedCreate, authorization: {} });
    const version = 'v1.0.0';
    const req = { params: { id }, authUser: { email: 'admin@example.com' }, get: name => name === 'origin' ? 'https://app.example' : 'same-origin' };
    const execute = async name => {
      const res = { headersSent: true, set() { return this; }, status: vi.fn().mockReturnThis(), json: vi.fn(() => { throw new Error('connection lost'); }) };
      await handlers[`/assistant/projects/:id/${name}`](req, res);
      expect(res.status).toHaveBeenCalledOnce();
      expect(res.status).toHaveBeenCalledWith(202);
    };
    await execute('build');
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } }; save();
    await execute('release');
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    await execute('enroll');
    expect(guardedCreate).not.toHaveBeenCalled();
  });
  it('marks build status uncertain if metadata cleanup fails after a write', async () => {
    const { post } = await preparedProject();
    const unlink = vi.spyOn(fs.promises, 'unlink').mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
    try { await post('/build').expect(500); }
    finally { unlink.mockRestore(); }
    expect((await post('/status').expect(200)).body.build).toMatchObject({ status: 'interrupted' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('marks completed publisher work uncertain if the final build status cannot be saved', async () => {
    const { metadata, post } = await preparedProject();
    const actualRename = fs.promises.rename.bind(fs.promises);
    const rename = vi.spyOn(fs.promises, 'rename');
    let writes = 0;
    rename.mockImplementation(async (...args) => { if (++writes === 2) throw new Error('disk offline'); return actualRename(...args); });
    fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: metadata.name, commit: metadata.commit, version: 'v1.0.0', image: `127.0.0.1:3003/integration-publisher/${metadata.name}:v1.0.0`, settings: { ports: [80], volumes: [] } }) });
    try {
      await post('/build').expect(202);
      await vi.waitFor(async () => expect((await post('/status')).body.build.status).toBe('interrupted'));
      expect(fetchImpl).toHaveBeenCalledOnce();
      await post('/build').expect(409);
    } finally { rename.mockRestore(); }
  });
  it('blocks concurrent enrollment until the first creation completes', async () => {
    const { metadata, post, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: ['/one', '/two'] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    let finish;
    guardedCreate.mockImplementationOnce(async (_req, res) => { await new Promise(resolve => { finish = resolve; }); res.status(200).json({ status: 'finished' }); });
    await post('/enroll').expect(202);
    await post('/enroll').expect(409);
    expect(guardedCreate.mock.calls[0][0].body.volume_name).toEqual(['my-project-data', 'my-project-data-2']);
    finish();
    await vi.waitFor(async () => expect((await post('/status')).body.enrollment.status).toBe('complete'));
  });
  it('uses a safe fallback when enrollment fails without an error message', async () => {
    const { metadata, post, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    guardedCreate.mockRejectedValueOnce({});
    await post('/enroll').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.enrollment).toMatchObject({ status: 'failed', error: 'Enrollment failed.' }));
  });
  it('uses a safe enrollment error when creation reports an unfinished result', async () => {
    const { metadata, post, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    guardedCreate.mockImplementationOnce(async (_req, res) => res.status(200).json({ status: 'failed' }));
    await post('/enroll').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.enrollment).toMatchObject({ status: 'failed', error: expect.stringContaining('instance list') }));
  });
  it('uses safe defaults when the build and release publisher fail without a message', async () => {
    const { metadata, post, save } = await preparedProject();
    fetchImpl.mockRejectedValueOnce({});
    await post('/build').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.build).toMatchObject({ status: 'failed', error: 'Could not build or publish the image.' }));
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } }; save();
    fetchImpl.mockRejectedValueOnce({});
    await post('/release').expect(202);
    await vi.waitFor(async () => expect((await post('/status')).body.release).toMatchObject({ status: 'failed', error: 'Could not create the release.' }));
  });
  it('refuses build and release when the publisher is missing and enrollment without a configured domain', async () => {
    const { id, metadata, save } = await preparedProject();
    const version = 'v1.0.0';
    metadata.build = { status: 'complete', commit: metadata.commit, version, image: `127.0.0.1:3003/integration-publisher/${metadata.name}:${version}`, settings: { ports: [80], volumes: [] } };
    metadata.release = { status: 'complete', commit: metadata.commit, version }; save();
    const isolated = express(); isolated.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; next(); });
    registerProjectUploadRoutes(isolated, { dataPath: dir, publicBaseUrl: 'https://app.example', selectedProfileConfig: () => ({ domain: '', profiles: { primary: { saashup_visible: true } } }), guardedCreate, authorization: { requireProtectedAdmin: (_req, _res, next) => next() } });
    const invoke = suffix => request(isolated).post(`/assistant/projects/${id}/${suffix}`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin');
    expect((await invoke('build').expect(503)).body.error).toContain('publisher');
    expect((await invoke('release').expect(503)).body.error).toContain('publisher');
    expect((await invoke('enroll').expect(422)).body.error).toContain('configured domain');
    expect(guardedCreate).not.toHaveBeenCalled();
    const unavailable = express(); unavailable.use((req, _res, next) => { req.authUser = { email: 'admin@example.com' }; next(); });
    registerProjectUploadRoutes(unavailable, { dataPath: dir, publicBaseUrl: 'https://app.example', authorization: { requireProtectedAdmin: (_req, _res, next) => next() } });
    expect((await request(unavailable).post(`/assistant/projects/${id}/enroll`).set('Origin', 'https://app.example').set('Sec-Fetch-Site', 'same-origin').expect(503)).body.error).toContain('enrollment is unavailable');
  });
  it('requires a valid repository and commit before building', async () => {
    const { metadata, post, save } = await preparedProject();
    delete metadata.repository; save();
    expect((await post('/build').expect(409)).body.error).toContain('Commit the project');
    metadata.repository = { name: metadata.name }; metadata.commit = 'invalid'; save();
    expect((await post('/build').expect(409)).body.error).toContain('Commit the project');
    delete metadata.commit; save();
    expect((await post('/build').expect(409)).body.error).toContain('Commit the project');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
