import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { sendOtpEmail, setEmailSenderForTests, setSmtpFallbackSenderForTests } from '../src/emailService.js';

process.env.EMAIL_FROM = 'Fishing Bid <amorelicious1@gmail.com>';
delete process.env.RESEND_API_KEY;
delete process.env.OTP_FROM_EMAIL;
const sentMessages = [];

after(() => {
  setEmailSenderForTests(null);
  setSmtpFallbackSenderForTests(null);
});

test('registration and password-reset OTPs use the branded Gmail sender', async () => {
  setEmailSenderForTests(async message => {
    sentMessages.push(message);
    return { messageId: `test-${sentMessages.length}` };
  });

  await sendOtpEmail({
    name: '<Buyer & Co>',
    email: 'buyer@example.test',
    otp: '123456'
  });
  await sendOtpEmail({
    name: 'Buyer',
    email: 'buyer@example.test',
    otp: '654321',
    purpose: 'password_reset'
  });

  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].from, 'Fishing Bid <amorelicious1@gmail.com>');
  assert.deepEqual(sentMessages[0].to, ['buyer@example.test']);
  assert.equal(sentMessages[0].subject, 'Verify your Fishing Bid account');
  assert.match(sentMessages[0].html, /Hello &lt;Buyer &amp; Co&gt;/);
  assert.match(sentMessages[0].text, /123456/);
  assert.equal(sentMessages[1].subject, 'Reset your Fishing Bid password');
  assert.match(sentMessages[1].html, /expires in 5 minutes/);
  assert.match(sentMessages[1].text, /654321/);
});

test('SMTP delivery failures return a safe generic error', async () => {
  setEmailSenderForTests(async () => {
    throw new Error('Sensitive SMTP authentication response');
  });

  await assert.rejects(
    sendOtpEmail({ name: 'Buyer', email: 'buyer@example.test', otp: '123456' }),
    error => error.status === 502
      && error.message === 'Could not send the verification email'
      && !error.message.includes('Sensitive SMTP')
  );
});

test('Resend delivers OTPs and falls back to configured SMTP when the sender is rejected', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = Object.fromEntries([
    'RESEND_API_KEY',
    'OTP_FROM_EMAIL',
    'SMTP_USER',
    'SMTP_PASS'
  ].map(key => [key, process.env[key]]));
  const resendRequests = [];
  const fallbackMessages = [];

  try {
    process.env.RESEND_API_KEY = 'test-resend-key';
    process.env.OTP_FROM_EMAIL = 'Fishing Bid <verify@example.test>';
    process.env.SMTP_USER = 'smtp@example.test';
    process.env.SMTP_PASS = 'test-smtp-password';
    globalThis.fetch = async (url, options) => {
      resendRequests.push({ url, options });
      return new Response(JSON.stringify({ id: 'resend_test' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    setEmailSenderForTests(null);

    const sent = await sendOtpEmail({
      name: 'Buyer',
      email: 'buyer@example.test',
      otp: '123456'
    });

    assert.equal(sent.id, 'resend_test');
    assert.equal(resendRequests[0].url, 'https://api.resend.com/emails');
    assert.equal(resendRequests[0].options.headers.Authorization, 'Bearer test-resend-key');
    const resendPayload = JSON.parse(resendRequests[0].options.body);
    assert.equal(resendPayload.from, process.env.OTP_FROM_EMAIL);
    assert.deepEqual(resendPayload.to, ['buyer@example.test']);
    assert.match(resendPayload.text, /123456/);

    globalThis.fetch = async () => new Response('{"message":"sender not verified"}', { status: 422 });
    setEmailSenderForTests(null);
    setSmtpFallbackSenderForTests(async payload => {
      fallbackMessages.push(payload);
      return { messageId: 'smtp_fallback_test' };
    });
    const fallback = await sendOtpEmail({
      name: 'Buyer',
      email: 'buyer@example.test',
      otp: '654321'
    });

    assert.equal(fallback.messageId, 'smtp_fallback_test');
    assert.equal(fallbackMessages[0].from, process.env.EMAIL_FROM);
    assert.match(fallbackMessages[0].text, /654321/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setEmailSenderForTests(null);
    setSmtpFallbackSenderForTests(null);
  }
});
