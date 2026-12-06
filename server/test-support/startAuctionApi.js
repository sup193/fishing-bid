import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAuctionDatabase } from './auctionTestData.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidemarket-auction-api-'));
const databasePath = path.join(tempDir, 'local-db.json');
process.env.TIDEMARKET_DATABASE = 'local';
process.env.TIDEMARKET_LOCAL_DB_PATH = databasePath;
process.env.JWT_SECRET = 'test-only-auction-jwt-secret';
process.env.ADMIN_EMAIL = 'admin@auction.test';
process.env.ADMIN_PASSWORD = 'auction-test-password';
process.env.NODE_ENV = 'test';
process.env.CLIENT_URL = '*';
process.env.PORT = process.env.PORT || '5000';
process.env.EMAIL_FROM = 'Fishing Bid <test@example.test>';
process.env.OTP_HASH_SECRET = 'test-only-otp-secret';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SECRET_KEY;
async function resetDatabase() {
  await createAuctionDatabase(databasePath);
  const database = JSON.parse(fs.readFileSync(databasePath, 'utf8'));
  database.reviews = {
    ...database.reviews,
    'e2e-pending-review': {
      order: 'e2e-review-order',
      buyer: 'buyer-1',
      fisherman: 'fisherman-1',
      rating: 5,
      comment: 'E2E moderation fixture',
      status: 'pending'
    }
  };
  fs.writeFileSync(databasePath, JSON.stringify(database, null, 2));
}
await resetDatabase();
const emailService = await import('../src/emailService.js');
emailService.setEmailSenderForTests(async payload => ({
  data: { id: 'test-email' },
  error: null
}));
process.on('exit', () => fs.rmSync(tempDir, { recursive: true, force: true }));
const { app, startServer } = await import('../src/index.js');
app.post('/__test/reset', async (req, res) => {
  if (process.env.NODE_ENV !== 'test' || process.env.TIDEMARKET_DATABASE !== 'local') {
    return res.sendStatus(404);
  }
  await resetDatabase();
  res.json({ reset: true });
});
await startServer();
