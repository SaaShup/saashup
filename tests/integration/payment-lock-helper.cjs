const { createPaymentGuard } = require('../../lib/payment-guard');
const identity = { issuer: 'https://identity.test', subject: 'buyer', email: 'buyer@example.test' };
const release = createPaymentGuard(process.argv[2]).acquire(identity, 'remove-card');
process.send('locked');
process.once('message', () => { release(); process.disconnect(); });
