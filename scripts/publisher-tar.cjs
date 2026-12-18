const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tar = require('tar-stream');

async function receiveProject(input, destination) {
  const extract = tar.extract();
  const paths = new Set();
  let entries = 0, size = 0, received = 0;
  const limit = new Transform({ transform(chunk, _encoding, callback) { received += chunk.length; callback(received > 210 * 1024 * 1024 ? new Error('Project archive too large.') : null, chunk); } });
  extract.on('entry', (header, stream, next) => {
    (async () => {
      let name = header.name;
      if (name === '.' || name === './') { if (header.type !== 'directory') throw Error('Invalid project root.'); stream.on('end', next); stream.resume(); return; }
      if (name.startsWith('./')) name = name.slice(2);
      if (name.endsWith('/')) name = name.slice(0, -1);
      if (++entries > 5000 || !name || name.startsWith('/') || name.includes('\\') || name.includes('\0') || /^[a-z]:/i.test(name) || name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw Error('Invalid project path.');
      if (paths.has(name)) throw Error('Duplicate project path.');
      paths.add(name);
      if (!['directory', 'file'].includes(header.type)) throw Error('Links and special files are not supported.');
      if (!Number.isSafeInteger(header.size) || header.size < 0 || (size += header.size) > 200 * 1024 * 1024) throw Error('Project size limit exceeded.');
      const target = path.join(destination, ...name.split('/'));
      if (header.type === 'directory') { await fsp.mkdir(target, { recursive: true, mode: 0o700 }); stream.on('end', next); stream.resume(); }
      else {
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        // Git records the owner executable bit; discard all other archive permissions.
        const mode = (header.mode & 0o111) ? 0o700 : 0o600;
        await pipeline(stream, fs.createWriteStream(target, { flags: 'wx', mode }));
        await fsp.chmod(target, mode);
        next();
      }
    })().catch(error => { stream.resume(); extract.destroy(error); });
  });
  await pipeline(input, limit, extract);
}
module.exports = { receiveProject };
