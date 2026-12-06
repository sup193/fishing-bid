import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  normalizeSmtpPassword,
  sendOtpEmail,
  setEmailSenderForTests,
  setSmtpSenderForTests,
  usesResend
} from '../src/emailService.js';

process.env.EMAIL_FROM = 'Fishing Bid <amorelicious1@gmail.com>';
delete process.env.RESEND_API_KEY;
delete process.env.OTP_FROM_EMAIL;
const sentMessages = [];

after(() => {
  setEmailSenderForTests(null);
  setSmtpSenderForTests(null);
});

test('Gmail app-password formatting is normalized and Resend test senders use SMTP', () => {
  assert.equal(normalizeSmtpPassword('smtp.gmail.com', 'abcd efgh ijkl mnop'), 'abcdefghijklmnop');
  assert.equal(normalizeSmtpPassword('smtp.example.test', 'password with spaces'), 'password with spaces');
  assert.equal(usesResend({
    RESEND_API_KEY: 'configured',
    OTP_FROM_EMAIL: 'Fishing Bid <onboarding@resend.dev>'
  }), false);
  assert.equal(usesResend({
    RESEND_API_KEY: 'configured',
    OTP_FROM_EMAIL: 'Fishing Bid <verify@example.test>'
  }), true);
  assert.equal(usesResend({
    RESEND_API_KEY: 'your_resend_api_key',
    OTP_FROM_EMAIL: 'Fishing Bid <verify@example.test>'
  }), false);
  assert.equal(usesResend({
    RESEND_API_KEY: 'replace-with-resend-api-key',
    OTP_FROM_EMAIL: 'Fishing Bid <verify@example.test>'
  }), false);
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

test('Gmail sending quota failures return an actionable retry response', async () => {
  setEmailSenderForTests(async () => {
    const error = new Error('550 5.4.5 Daily user sending limit exceeded');
    error.code = 'EENVELOPE';
    error.responseCode = 550;
    throw error;
  });

  await assert.rejects(
    sendOtpEmail({ name: 'Buyer', email: 'buyer@example.test', otp: '123456' }),
    error => error.status === 429
      && error.retryAfter === 3600
      && /sending limit reached/i.test(error.message)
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
    setSmtpSenderForTests(async payload => {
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

    globalThis.fetch = async () => new Response('{"message":"temporarily unavailable"}', { status: 503 });
    const unavailableFallback = await sendOtpEmail({
      name: 'Buyer',
      email: 'buyer@example.test',
      otp: '111222'
    });
    assert.equal(unavailableFallback.messageId, 'smtp_fallback_test');
    assert.match(fallbackMessages[1].text, /111222/);

    globalThis.fetch = async () => { throw new Error('Resend network unavailable'); };
    const networkFallback = await sendOtpEmail({
      name: 'Buyer',
      email: 'buyer@example.test',
      otp: '333444'
    });
    assert.equal(networkFallback.messageId, 'smtp_fallback_test');
    assert.match(fallbackMessages[2].text, /333444/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setEmailSenderForTests(null);
    setSmtpSenderForTests(null);
  }
});

test('Resend shared test sender routes OTP directly through SMTP', async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = Object.fromEntries([
    'RESEND_API_KEY',
    'OTP_FROM_EMAIL',
    'SMTP_USER',
    'SMTP_PASS'
  ].map(key => [key, process.env[key]]));
  let resendRequested = false;
  let smtpMessage;

  try {
    process.env.RESEND_API_KEY = 'test-resend-key';
    process.env.OTP_FROM_EMAIL = 'Fishing Bid <onboarding@resend.dev>';
    process.env.SMTP_USER = 'smtp@example.test';
    process.env.SMTP_PASS = 'test-smtp-password';
    globalThis.fetch = async () => {
      resendRequested = true;
      throw new Error('The shared Resend test sender cannot deliver to arbitrary recipients');
    };
    setEmailSenderForTests(null);
    setSmtpSenderForTests(async message => {
      smtpMessage = message;
      return { messageId: 'smtp_direct_test' };
    });

    const sent = await sendOtpEmail({
      name: 'Buyer',
      email: 'buyer@example.test',
      otp: '445566'
    });

    assert.equal(sent.messageId, 'smtp_direct_test');
    assert.equal(resendRequested, false);
    assert.equal(smtpMessage.from, process.env.EMAIL_FROM);
    assert.deepEqual(smtpMessage.to, ['buyer@example.test']);
    assert.match(smtpMessage.text, /445566/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setEmailSenderForTests(null);
    setSmtpSenderForTests(null);
  }
});
