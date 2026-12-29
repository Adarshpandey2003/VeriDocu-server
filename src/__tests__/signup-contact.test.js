import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { mockQuery, mockSendOtpEmail } from './setup.js';

const send = vi.hoisted(() => vi.fn());
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));

process.env.JWT_SECRET = 'test-secret';

async function buildApp() {
  // A fresh module graph stands in for a new serverless instance: empty memory.
  vi.resetModules();
  const { default: authRouter } = await import('../routes/auth.routes.js');
  const { errorHandler } = await import('../middleware/errorHandler.js');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

const company = { name: 'Asha', email: 'asha@acme.in', password: 'StrongPass1!', accountType: 'company', companyName: 'Acme' };

describe('company sign-up', () => {
  const env = process.env.NODE_ENV;
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendOtpEmail.mockResolvedValue({ ok: true, messageId: 'id' });
    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('FROM otp_codes') && sql.startsWith('SELECT')) return { rows: [{ code: '123456' }] };
      if (sql.includes('information_schema')) return { rows: [{ column_name: 'password_hash' }] };
      if (sql.startsWith('INSERT INTO users')) return { rows: [{ id: 'u1', email: company.email, account_type: 'company', name: 'Asha' }] };
      return { rows: [] };
    });
  });
  afterEach(() => { process.env.NODE_ENV = env; });

  it('finishes when another instance handles the email code', async () => {
    const reg = await request(await buildApp()).post('/api/auth/register').send(company);
    expect(reg.status).toBe(201);
    expect(JSON.stringify(reg.body)).not.toContain('$2');

    const res = await request(await buildApp()).post('/api/auth/verify-email')
      .send({ email: company.email, code: '123456', registrationData: reg.body.registrationData });
    expect(res.status).toBe(200);
    expect(res.body.user.accountType).toBe('company');
    const insert = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO companies'));
    expect(insert[1]).toEqual(['Acme', 'acme', 'u1']);
  });

  it('rejects a token issued for a different email', async () => {
    const reg = await request(await buildApp()).post('/api/auth/register').send(company);
    const res = await request(await buildApp()).post('/api/auth/verify-email')
      .send({ email: 'other@acme.in', code: '123456', registrationData: reg.body.registrationData });
    expect(res.status).toBe(400);
  });

  it('reports a failed verification email in production', async () => {
    process.env.NODE_ENV = 'production';
    mockSendOtpEmail.mockResolvedValue({ skipped: true });
    const res = await request(await buildApp()).post('/api/auth/register').send(company);
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/could not send/i);
  });
});

describe('POST /api/contact', () => {
  const msg = { name: 'Asha', email: 'asha@acme.in', company: 'Acme', subject: 'sales', message: 'Hello <b>team</b>' };
  const buildContactApp = async (key) => {
    vi.resetModules();
    vi.doUnmock('../utils/mailer.js');
    if (key) process.env.RESEND_API_KEY = key; else delete process.env.RESEND_API_KEY;
    const { default: router } = await import('../routes/contact.routes.js');
    const { errorHandler } = await import('../middleware/errorHandler.js');
    const app = express();
    app.use(express.json());
    app.use('/api/contact', router);
    app.use(errorHandler);
    return app;
  };
  beforeEach(() => { send.mockReset(); send.mockResolvedValue({ data: { id: 'm1' }, error: null }); });

  it('emails the team, with replies going to the sender', async () => {
    const res = await request(await buildContactApp('k')).post('/api/contact').send(msg);
    expect(res.status).toBe(201);
    const mail = send.mock.calls[0][0];
    expect(mail.replyTo).toBe('asha@acme.in');
    expect(mail.html).toContain('Hello &lt;b&gt;team&lt;/b&gt;');
  });

  it('rejects an invalid message without sending', async () => {
    const res = await request(await buildContactApp('k')).post('/api/contact').send({ ...msg, email: 'nope' });
    expect(res.status).toBe(400);
    expect(send).not.toHaveBeenCalled();
  });

  it('fails when the email provider rejects it or is not configured', async () => {
    send.mockResolvedValue({ data: null, error: { message: 'bad key' } });
    expect((await request(await buildContactApp('k')).post('/api/contact').send(msg)).status).toBe(502);
    expect((await request(await buildContactApp(null)).post('/api/contact').send(msg)).status).toBe(502);
  });
});
