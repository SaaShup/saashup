const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// mkdir is an atomic cross-process lock. Locks have no expiry: if a process
// crashes during an operation the lock remains, so removal fails closed.
function createPaymentGuard(dataPath) {
  const root = path.join(dataPath, 'payment-locks');
  function identityKey(identity) {
    if (!identity || !identity.issuer || !identity.subject) return '';
    return crypto.createHash('sha256').update(JSON.stringify([identity.issuer, identity.subject])).digest('hex');
  }
  function acquire(identity, purpose) {
    const key = identityKey(identity);
    if (!key) throw Object.assign(new Error('A verified sign-in is required for payment coordination.'), { status: 403 });
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = path.join(root, key);
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') throw Object.assign(new Error('Another instance or payment operation is in progress. Please try again later.'), { status: 409 });
      throw error;
    }
    try { fs.writeFileSync(path.join(dir, 'operation.json'), JSON.stringify({ purpose, started_at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' }); }
    catch (error) { throw error; } // Leave the lock in place on an uncertain write.
    let released = false;
    return () => {
      if (released) return;
      fs.unlinkSync(path.join(dir, 'operation.json'));
      fs.rmdirSync(dir);
      released = true;
    };
  }
  return { acquire, identityKey };
}
module.exports = { createPaymentGuard };
