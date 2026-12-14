const crypto = require('crypto');

// The customer store serializes updates; an interrupted operation remains locked
// until its outcome has been investigated and the context is repaired.
function createPaymentGuard(customerStore) {
  function identityKey(identity) {
    if (!identity || !identity.issuer || !identity.subject) return '';
    return crypto.createHash('sha256').update(JSON.stringify([identity.issuer, identity.subject])).digest('hex');
  }
  async function acquire(identity, purpose) {
    const key = identityKey(identity);
    if (!key) throw Object.assign(new Error('A verified sign-in is required for payment coordination.'), { status: 403 });
    const token = crypto.randomUUID();
    await customerStore.update(state => {
      state.payment_locks ||= {};
      if (state.payment_locks[key]) throw Object.assign(new Error('Another instance or payment operation is in progress. Please try again later.'), { status: 409 });
      state.payment_locks[key] = { purpose, started_at: new Date().toISOString(), token };
    });
    let released = false;
    return async () => {
      if (released) return;
      await customerStore.update(state => {
        if (state.payment_locks?.[key]?.token !== token) throw new Error('Payment operation lock has changed.');
        delete state.payment_locks[key];
      });
      released = true;
    };
  }
  return { acquire, identityKey };
}
module.exports = { createPaymentGuard };
