const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function createAssistantUsage({ dataPath, now = () => new Date() } = {}) {
  if (dataPath) fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
  const file = dataPath ? path.join(dataPath, 'assistant-usage.sqlite') : ':memory:';
  const db = new DatabaseSync(file);
  if (dataPath) fs.chmodSync(file, 0o600);
  db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS usage (identity TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL, PRIMARY KEY(identity, day))');
  const update = db.prepare('INSERT INTO usage (identity, day, requests) VALUES (?, ?, 1) ON CONFLICT(identity, day) DO UPDATE SET requests = requests + 1 WHERE requests < ? RETURNING requests');
  const lookup = db.prepare('SELECT requests FROM usage WHERE identity = ? AND day = ?');
  return {
    status(email, limit) {
      const identity = crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
      const day = now().toISOString().slice(0, 10);
      const used = lookup.get(identity, day)?.requests || 0;
      return { used, limit, remaining: Math.max(0, limit - used), resets_at: new Date(`${day}T00:00:00.000Z`).getTime() + 86400000 };
    },
    consume(email, limit) {
      const identity = crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
      const day = now().toISOString().slice(0, 10);
      const row = update.get(identity, day, limit);
      return row ? { allowed: true, used: row.requests, limit } : { allowed: false, limit };
    },
    close() { db.close(); },
  };
}
module.exports = { createAssistantUsage };
