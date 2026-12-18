const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function publisherSecret(dataPath) {
  fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
  const file = path.join(dataPath, 'publisher-secret');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const secret = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid publisher secret.');
  return secret;
}


module.exports = { publisherSecret };
