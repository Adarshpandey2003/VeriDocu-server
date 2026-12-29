import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { body, validationResult } from 'express-validator';
import pool from '../config/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { protect } from '../middleware/auth.js';
import { sendOtpEmail } from '../utils/mailer.js';
import { sealRegistration, openRegistration } from '../utils/pendingRegistration.js';
import passport from '../config/passport.js';

// Temporary in-memory store for OAuth authorization codes
// In production, use Redis or database with TTL
const authCodeStore = new Map();

// Server-side store for pending registration data (avoids sending bcrypt hash to client)
const pendingRegistrations = new Map();

function storePendingRegistration(email, data) {
  const key = email.toLowerCase();
  pendingRegistrations.set(key, { data, expiresAt: Date.now() + 10 * 60 * 1000 });
  setTimeout(() => pendingRegistrations.delete(key), 10 * 60 * 1000);
}

function retrievePendingRegistration(email) {
  const key = email.toLowerCase();
  const entry = pendingRegistrations.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { pendingRegistrations.delete(key); return null; }
  return entry.data;
}

function deletePendingRegistration(email) {
  pendingRegistrations.delete(email.toLowerCase());
}

// Temporary store for Google profile data (for new user registration)
const googleProfileStore = new Map();

// Temporary store for LinkedIn profile data (for new user registration)
const linkedinProfileStore = new Map();

function storeLinkedinProfile(code, profileData) {
  linkedinProfileStore.set(code, {
    profileData,
    expiresAt: Date.now() + 10 * 60 * 1000
  });
  setTimeout(() => linkedinProfileStore.delete(code), 10 * 60 * 1000);
}

function retrieveLinkedinProfile(code) {
  const data = linkedinProfileStore.get(code);
  if (!data) return null;
  if (Date.now() > data.expiresAt) {
    linkedinProfileStore.delete(code);
    return null;
  }
  return data.profileData;
}

function deleteLinkedinProfile(code) {
  linkedinProfileStore.delete(code);
}

function storeAuthCode(code, userId, userData) {
  authCodeStore.set(code, {
    userId,
    userData,
    expiresAt: Date.now() + 5 * 60 * 1000 // 5 minutes TTL
  });
  
  // Auto-cleanup after TTL
  setTimeout(() => authCodeStore.delete(code), 5 * 60 * 1000);
}

function storeGoogleProfile(code, profileData) {
  googleProfileStore.set(code, {
    profileData,
    expiresAt: Date.now() + 10 * 60 * 1000 // 10 minutes TTL for profile completion
  });
  
  // Auto-cleanup after TTL
  setTimeout(() => googleProfileStore.delete(code), 10 * 60 * 1000);
}

function retrieveGoogleProfile(code) {
  const data = googleProfileStore.get(code);
  if (!data) return null;
  
  // Check if expired
  if (Date.now() > data.expiresAt) {
    googleProfileStore.delete(code);
    return null;
  }
  
  // Don't delete yet - user might need to retry form
  return data.profileData;
}

function deleteGoogleProfile(code) {
  googleProfileStore.delete(code);
}

function retrieveAuthCode(code) {
  const data = authCodeStore.get(code);
  if (!data) return null;
  
  // Check if expired
  if (Date.now() > data.expiresAt) {
    authCodeStore.delete(code);
    return null;
  }
  
  // Delete after retrieval (one-time use)
  authCodeStore.delete(code);
  return data;
}

if (process.env.NODE_ENV !== 'production') console.log('🔥 Auth routes loaded');

// Use global fetch (Node 18+) to call Google reCAPTCHA verify endpoint. If your Node runtime
// does not include global fetch, install node-fetch and import it here.

// reCAPTCHA v3 is browser-only — `grecaptcha` needs a DOM, and Google ships no v3
// equivalent for native clients. The mobile app identifies itself with this header
// and skips the check; every browser client still has to pass one.
function isMobileClient(req) {
  return String(req.get('x-client-platform') || '').toLowerCase() === 'mobile';
}

async function verifyRecaptchaToken(token, action = '') {
  const secret = process.env.RECAPTCHA_SECRET;
  if (!secret) {
    // If secret is not configured, skip verification (dev mode)
    return { ok: true, skipped: true };
  }

  if (!token) {
    // No token provided by client
    console.warn('reCAPTCHA verification skipped: no token provided by client');
    return { ok: false, reason: 'no_token' };
  }

  try {
    const params = new URLSearchParams();
    params.append('secret', secret);
    params.append('response', token);

    const resp = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const data = await resp.json();
    // Log the response (without token) to help debug verification failures in dev
    if (!data.success || (typeof data.score === 'number' && data.score < parseFloat(process.env.RECAPTCHA_MIN_SCORE || '0.5'))) {
      console.warn('reCAPTCHA siteverify response:', {
        success: data.success,
        score: data.score,
        action: data.action,
        hostname: data.hostname,
        'error-codes': data['error-codes'] || data['error_codes'] || null,
      });
    }
    // For reCAPTCHA v3 there is a score value (0.0 - 1.0). Use RECAPTCHA_MIN_SCORE env or default 0.5
    const minScore = parseFloat(process.env.RECAPTCHA_MIN_SCORE || '0.5');
    if (!data.success) return { ok: false, reason: 'recaptcha_failed', detail: data };
    if (typeof data.score === 'number' && data.score < minScore) return { ok: false, reason: 'low_score', score: data.score };

    return { ok: true, data };
  } catch (err) {
    return { ok: false, reason: 'verify_error', error: err };
  }
}

const router = express.Router();

// Helper to detect which password column exists in users table ('password_hash' or 'password')
async function detectPasswordColumn() {
  try {
    const res = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name IN ('password_hash','password')`
    );
    const cols = res.rows.map(r => r.column_name);
    if (cols.includes('password_hash')) return 'password_hash';
    if (cols.includes('password')) return 'password';
    return null;
  } catch (err) {
    console.warn('Could not detect password column:', err.message || err);
    return null;
  }
}

// Generic column detector with simple in-memory cache
const _columnCache = {};
async function detectColumn(table, candidates = []) {
  const key = `${table}:${candidates.join(',')}`;
  if (_columnCache[key]) return _columnCache[key];
  try {
    const placeholders = candidates.map((c, i) => `'${c}'`).join(',');
    const res = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = $1 AND column_name IN (${candidates.map((_, i) => '$' + (i + 2)).join(',')})`,
      [table, ...candidates]
    );
    const cols = res.rows.map(r => r.column_name);
    // Return first matching candidate in order
    for (const c of candidates) {
      if (cols.includes(c)) {
        _columnCache[key] = c;
        return c;
      }
    }
    _columnCache[key] = null;
    return null;
  } catch (err) {
    console.warn('detectColumn error:', err.message || err);
    _columnCache[key] = null;
    return null;
  }
}

// Helper to generate 6-digit numeric code
function generateOtpCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Normalize email for OTP storage/lookup: trim and lowercase only
function normalizeEmailForOtp(email) {
  if (!email) return email;
  return String(email).trim().toLowerCase();
}
// POST /api/auth/otp/request
// Body: { email, purpose: 'login'|'register', accountType? }
router.post('/otp/request', async (req, res, next) => {
  try {
    const { email, purpose = 'login', accountType } = req.body;
    if (!email) return next(new AppError('Email is required', 400));
    const normEmail = normalizeEmailForOtp(email);
    // (debug logging removed)

    // If register, ensure user doesn't already exist
    const userCheck = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (purpose === 'register' && userCheck.rows.length > 0) {
      return next(new AppError('User already exists', 409));
    }
    if (purpose === 'login' && userCheck.rows.length === 0) {
      return next(new AppError('User not found; please register first', 404));
    }

    const code = generateOtpCode();

    // Remove any existing OTPs for this email to avoid multiple valid codes
    try {
      await pool.query('DELETE FROM otp_codes WHERE email = $1', [normEmail]);
    } catch (delErr) {
      console.warn('[OTP] Failed to delete existing otps for', email, delErr.message || delErr);
    }

    // Store code with PostgreSQL NOW() + INTERVAL to avoid timezone issues
    await pool.query(
      `INSERT INTO otp_codes (email, code, purpose, expires_at, created_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes', NOW())`,
      [normEmail, code, purpose]
    );

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[OTP] Recipient: ${email} | Purpose: ${purpose} | Code: ${code}`);
    }

    // Send via email (await to catch errors immediately)
    let emailSent = false;
    try {
      const emailResult = await sendOtpEmail(email, code, purpose);
      if (emailResult.ok) {
        console.log(`[OTP] ✅ Email sent successfully! Message ID: ${emailResult.messageId}`);
        emailSent = true;
      } else if (emailResult.skipped) {
        console.warn(`[OTP] ⚠️  Email sending skipped (SendGrid not configured)`);
      } else {
        console.error(`[OTP] ❌ Failed to send email to ${email}`);
        if (emailResult.error) {
          console.error(`[OTP]    Error: ${emailResult.error.message || emailResult.error}`);
        }
      }
    } catch (err) {
      console.error('[OTP] ❌ Error sending email:', err.message || err);
      if (err.response) {
        console.error('[OTP] SendGrid response:', JSON.stringify(err.response.body, null, 2));
      }
    }

    // Always return success so users can still use the app during testing/development
    // The OTP code is logged above and stored in database for verification
    res.json({ 
      success: true, 
      message: emailSent ? 'OTP sent to your email' : 'OTP generated (check server console in development)', 
      mailSent: emailSent 
    });
  } catch (error) {
    next(error);
  }
});

// POST /api/auth/otp/verify
// Body: { email, code, purpose: 'login'|'register', name?, accountType? }
router.post('/otp/verify', async (req, res, next) => {
  try {
    const { email, code, purpose = 'login', name, accountType = 'candidate' } = req.body;
    if (!email || !code) return next(new AppError('Email and code are required', 400));
    const normEmail = normalizeEmailForOtp(email);
    // (debug logging removed)

    const result = await pool.query(
      `SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND purpose = $3 AND expires_at > NOW()`,
      [normEmail, code, purpose]
    );

    // (debug logging removed)

    if (result.rows.length === 0) {
      return next(new AppError('Invalid or expired code', 400));
    }

  // Delete used codes for this email/purpose
  await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [normEmail, purpose]);

    // If register: create user and profile
    // Try to find the user by the original email or the normalized email used for OTP storage.
    const userResult = await pool.query(
      'SELECT id, email, account_type, is_pro, plan_tier FROM users WHERE email = $1 OR email = $2',
      [email, normEmail]
    );
    // (debug logging removed)
    let user = userResult.rows[0];
    if (purpose === 'register') {
      if (user) return next(new AppError('User already exists', 409));
      // Insert user (users table has 'password' column and 'name' column)
      const insertQuery = `INSERT INTO users (email, password, account_type, name, created_at) VALUES ($1, $2, $3, $4, NOW()) RETURNING id, email, account_type, name`;
      const insert = await pool.query(insertQuery, [email, null, accountType, name || null]);
      user = insert.rows[0];

      // Create candidate/company profile as appropriate
      if (accountType === 'candidate') {
        await pool.query(`INSERT INTO candidates (user_id, created_at) VALUES ($1, NOW())`, [user.id]);
      } else if (accountType === 'company') {
        const slug = (name || email.split('@')[0]).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        await pool.query(`INSERT INTO companies (user_id, slug, created_at) VALUES ($1, $2, NOW())`, [user.id, slug]);
      }
    } else {
      // login flow: require existing user
      if (!user) return next(new AppError('User not found', 404));
    }

    // Generate token and return user info (omit password)
    const token = generateToken(user.id);

    res.json({
      success: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        accountType: user.account_type || accountType,
        isPro: !!user.is_pro,
        planTier: user.plan_tier || 'free',
      },
    });
  } catch (error) {
    next(error);
  }
});

// Generate JWT token with optional user data
const generateToken = (id, extraClaims = {}) => {
  const payload = { id, ...extraClaims };
  return jwt.sign(payload, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

// @route   POST /api/auth/register
// @desc    Register a new user and create account immediately
// @access  Public
router.post(
  '/register',
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('email').isEmail().withMessage('Valid email is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('accountType').isIn(['candidate', 'company']).withMessage('Invalid account type'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { name, email, password, accountType, companyName, recaptchaToken } = req.body;

      // Verify reCAPTCHA token if configured
      if (process.env.RECAPTCHA_SECRET && !isMobileClient(req)) {
        const vr = await verifyRecaptchaToken(recaptchaToken, 'register');
        if (!vr.ok) {
          return next(new AppError('reCAPTCHA verification failed', 400));
        }
      }

      // Check if user already exists
      const userExists = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
      if (userExists.rows.length > 0) {
        return next(new AppError('User already exists with this email', 409));
      }

      // Hash password
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash(password, salt);

      // OTP verification is always required for registration
      // Generate OTP for email verification
      const code = generateOtpCode();
      
      // Delete any existing OTP codes for this email
      try {
        await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [email, 'register']);
      } catch (delErr) {
        console.warn('[AUTH] Failed to delete existing OTP codes for', email, delErr.message || delErr);
      }

      // Store OTP with register purpose
      await pool.query(
        `INSERT INTO otp_codes (email, code, purpose, expires_at, created_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes', NOW())`,
        [email, code, 'register']
      );

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[AUTH] Registration OTP for: ${email} | Code: ${code}`);
      }

      // Send verification email
      let mailSent = false;
      try {
        const emailResult = await sendOtpEmail(email, code, 'register');
        if (emailResult.ok) {
          mailSent = true;
          console.log(`[AUTH] ✅ Registration email sent successfully! Message ID: ${emailResult.messageId}`);
        } else if (emailResult.skipped) {
          console.warn(`[AUTH] ⚠️  Email sending skipped (Resend not configured)`);
        } else {
          console.error(`[AUTH] ❌ Failed to send registration email to ${email}`);
          if (emailResult.error) {
            console.error(`[AUTH]    Error: ${emailResult.error.message || emailResult.error}`);
          }
        }
      } catch (err) {
        console.error('[AUTH] ❌ Error sending registration OTP:', err.message || err);
      }

      // Without the code nobody can finish signing up, so don't claim it was sent.
      // Outside production the code is in the server log instead.
      if (!mailSent && process.env.NODE_ENV === 'production') {
        return next(new AppError('We could not send your verification code. Please try again in a few minutes.', 502));
      }

      // Return success with OTP requirement; keep registration data server-side,
      // with an encrypted copy for when another instance handles /verify-email
      const pending = { name, hashedPassword, accountType, companyName };
      storePendingRegistration(email, pending);

      res.status(201).json({
        success: true,
        message: 'Verification code sent to your email. Please verify to complete registration.',
        requiresVerification: true,
        email: email,
        mailSent,
        registrationData: {
          name,
          accountType,
          companyName,
          pendingToken: sealRegistration(email, pending),
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

// @route   POST /api/auth/verify-email
// @desc    Verify email and create account after registration
// @access  Public
router.post('/verify-email', async (req, res, next) => {
  try {
    const { email, code, registrationData } = req.body;
    if (!email || !code) {
      return next(new AppError('Email and verification code are required', 400));
    }

    // Prefer server-side store; fall back to request body for backward compat
    const serverRegData = retrievePendingRegistration(email);
    const effectiveRegData = serverRegData
      || openRegistration(email, registrationData?.pendingToken)
      || registrationData;

    if (!effectiveRegData?.name || !effectiveRegData?.hashedPassword || !effectiveRegData?.accountType) {
      return next(new AppError('Registration data not found. Please register again.', 400));
    }

    // Check if code is valid - NO NORMALIZATION
    const result = await pool.query(
      `SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND purpose = $3 AND expires_at > NOW()`,
      [email, code, 'register']
    );

    if (result.rows.length === 0) {
      return next(new AppError('Invalid or expired verification code', 400));
    }

    // Delete used code and pending registration data
    await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [email, 'register']);
    deletePendingRegistration(email);

    // Check if user already exists (edge case: created between register and verify)
    const existingUser = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existingUser.rows.length > 0) {
      return next(new AppError('User already exists with this email', 409));
    }

    // Now create the user account
    const { name, hashedPassword, accountType, companyName } = effectiveRegData;
    
    // Create user - insert name into users table along with other data
    const pwColCreate = await detectPasswordColumn() || 'password_hash';
    const createQuery = `INSERT INTO users (email, ${pwColCreate}, account_type, name, created_at) VALUES ($1, $2, $3, $4, NOW()) RETURNING id, email, account_type, name`;
    const userResult = await pool.query(createQuery, [email, hashedPassword, accountType, name]);

    const user = userResult.rows[0];

    // If company account, create company profile
    if (accountType === 'company') {
      const slug = (companyName || name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      await pool.query(
        `INSERT INTO companies (name, slug, user_id, created_at) VALUES ($1, $2, $3, NOW())`,
        [companyName || name, slug, user.id]
      );
    }

    // If candidate account, create candidate profile
    if (accountType === 'candidate') {
      await pool.query(
        `INSERT INTO candidates (user_id, full_name, created_at) VALUES ($1, $2, NOW())`,
        [user.id, name]
      );
    }

    // Generate token
    const token = generateToken(user.id);

    res.json({
      success: true,
      message: 'Email verified and account created successfully!',
      token,
      user: {
        id: user.id,
        email: user.email,
        accountType: user.account_type,
        name: user.name,
        isPro: !!user.is_pro,
        planTier: user.plan_tier || 'free',
      },
    });
  } catch (error) {
    next(error);
  }
});


// @route   POST /api/auth/login
// @desc    Login user
// @access  Public
router.post(
  '/login',
  [
    body('email').isEmail().withMessage('Valid email is required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { email, password, recaptchaToken } = req.body;

      // Verify reCAPTCHA token if configured
      if (process.env.RECAPTCHA_SECRET && !isMobileClient(req)) {
        const vr = await verifyRecaptchaToken(recaptchaToken, 'login');
        if (!vr.ok) {
          return next(new AppError('reCAPTCHA verification failed', 400));
        }
      }

      // Check which password column exists and query accordingly
      const pwCol = await detectPasswordColumn();
      if (!pwCol) return next(new AppError('Server misconfiguration: no password column found', 500));

      const result = await pool.query(
        `SELECT id, email, ${pwCol} as password_value, account_type, name, is_pro, plan_tier FROM users WHERE email = $1`,
        [email]
      );

      if (result.rows.length === 0) {
        return next(new AppError('Invalid credentials', 401));
      }

      const user = result.rows[0];

      // Check if user has a password (OAuth-only users have NULL password)
      if (!user.password_value) {
        return next(new AppError('This account uses Google sign-in. Please log in with Google.', 401));
      }

      // Check password against stored password field (aliased to password_value)
      const isMatch = await bcrypt.compare(password, user.password_value);
      if (!isMatch) {
        return next(new AppError('Invalid credentials', 401));
      }

      // If OTP-on-login is enabled, send a one-time code and require verification
      // Tester accounts (listed in TESTER_EMAILS env or matching tester@veriboard.in) bypass OTP
      const testerEmails = (process.env.TESTER_EMAILS || 'tester@veriboard.in')
        .split(',').map(e => e.trim().toLowerCase());
      const isTester = testerEmails.includes(email.toLowerCase());

      const enableOtpOnLogin = process.env.ENABLE_OTP_ON_LOGIN === 'true';
      if (enableOtpOnLogin && !isTester) {
        const code = generateOtpCode();
        if (process.env.NODE_ENV !== 'production') {
          console.log(`[AUTH] Login OTP for: ${email} | Code: ${code}`);
        }
        
        // Delete any existing OTPs for this email before creating a new one
        try {
          await pool.query('DELETE FROM otp_codes WHERE email = $1', [email]);
        } catch (delErr) {
          console.warn('[AUTH] Failed to delete existing otps for', email, delErr.message || delErr);
        }

        // Use PostgreSQL NOW() + INTERVAL to avoid timezone issues
        await pool.query(
          `INSERT INTO otp_codes (email, code, purpose, expires_at, created_at)
           VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes', NOW())`,
          [email, code, '2fa']
        );
        
        // Send OTP email (fire-and-forget, don't wait)
        sendOtpEmail(email, code, 'login').catch(err => {
          console.error('[AUTH] Background email send error for login OTP:', err.message || err);
        });
        
        return res.json({ success: true, otpRequired: true, message: 'OTP sent to email' });
      }

      // Get name - for candidates from candidates table, for companies from users table
      let displayName = user.name || email.split('@')[0]; // Default to name from users table or email prefix
      
      if (user.account_type === 'candidate') {
        // For candidates, get full_name from candidates table
        const candNameCol = await detectColumn('candidates', ['full_name', 'name', 'first_name']);
        if (candNameCol === 'full_name' || candNameCol === 'name') {
          const candidateResult = await pool.query(`SELECT ${candNameCol} as candidate_name FROM candidates WHERE user_id = $1`, [user.id]);
          if (candidateResult.rows.length > 0 && candidateResult.rows[0].candidate_name) {
            displayName = candidateResult.rows[0].candidate_name;
          }
        } else if (candNameCol === 'first_name') {
          // try to assemble from first_name and last_name if available
          const candidateResult = await pool.query(`SELECT first_name, last_name FROM candidates WHERE user_id = $1`, [user.id]);
          if (candidateResult.rows.length > 0) {
            const r = candidateResult.rows[0];
            displayName = [r.first_name, r.last_name].filter(Boolean).join(' ') || displayName;
          }
        }
      }

      // Generate token
      const token = generateToken(user.id);

      res.json({
        success: true,
        token,
        user: {
          id: user.id,
          name: displayName,
          email: user.email,
          accountType: user.account_type,
          role: user.account_type,
          isPro: !!user.is_pro,
        planTier: user.plan_tier || 'free',
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

// @route   POST /api/auth/verify-login-otp
// @desc    Verify OTP code sent during login
// @access  Public
router.post(
  '/verify-login-otp',
  [
    body('email').isEmail().withMessage('Valid email is required'),
    body('code').notEmpty().withMessage('Verification code is required'),
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { email, code } = req.body;

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[AUTH] Verifying login OTP for: ${email}`);
      }

      // Check if code is valid
      const result = await pool.query(
        `SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND purpose = $3 AND expires_at > NOW()`,
        [email, code, '2fa']
      );

      if (result.rows.length === 0) {
        return next(new AppError('Invalid or expired verification code', 400));
      }

      // Delete used code
      await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [email, '2fa']);

      // Get user information
      const pwCol = await detectPasswordColumn();
      if (!pwCol) return next(new AppError('Server misconfiguration: no password column found', 500));

      const userResult = await pool.query(
        `SELECT id, email, account_type, name, is_pro, plan_tier FROM users WHERE email = $1`,
        [email]
      );

      if (userResult.rows.length === 0) {
        return next(new AppError('User not found', 404));
      }

      const user = userResult.rows[0];

      // Get name - for candidates from candidates table, for companies from users table
      let displayName = user.name || email.split('@')[0];

      if (user.account_type === 'candidate') {
        const candNameCol = await detectColumn('candidates', ['full_name', 'name', 'first_name']);
        if (candNameCol === 'full_name' || candNameCol === 'name') {
          const candidateResult = await pool.query(`SELECT ${candNameCol} as candidate_name FROM candidates WHERE user_id = $1`, [user.id]);
          if (candidateResult.rows.length > 0 && candidateResult.rows[0].candidate_name) {
            displayName = candidateResult.rows[0].candidate_name;
          }
        } else if (candNameCol === 'first_name') {
          const candidateResult = await pool.query(`SELECT first_name, last_name FROM candidates WHERE user_id = $1`, [user.id]);
          if (candidateResult.rows.length > 0) {
            const r = candidateResult.rows[0];
            displayName = [r.first_name, r.last_name].filter(Boolean).join(' ') || displayName;
          }
        }
      }

      // Generate token
      const token = generateToken(user.id);

      res.json({
        success: true,
        message: 'Login successful!',
        token,
        user: {
          id: user.id,
          name: displayName,
          email: user.email,
          accountType: user.account_type,
          role: user.account_type,
          isPro: !!user.is_pro,
          planTier: user.plan_tier || 'free',
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

// @route   GET /api/auth/me
// @desc    Get current user
// @access  Private
router.get('/me', protect, async (req, res, next) => {
  try {
    res.json({
      success: true,
      user: req.user,
    });
  } catch (error) {
    next(error);
  }
});

// @route   POST /api/auth/logout
// @desc    Logout endpoint (stateless JWT apps usually just clear client tokens)
// @access  Public
router.post('/logout', async (req, res, next) => {
  try {
    // Nothing to do server-side for stateless JWTs. Return success so clients don't error.
    res.json({ success: true, message: 'Logged out' });
  } catch (error) {
    next(error);
  }
});

// @route   POST /api/auth/change-password
// @desc    Change password for authenticated user
// @access  Private
router.post('/change-password', protect, [
  body('currentPassword').notEmpty().withMessage('Current password is required'),
  body('newPassword').isLength({ min: 8 }).withMessage('New password must be at least 8 characters'),
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { currentPassword, newPassword } = req.body;
    const pwCol = await detectPasswordColumn();
    if (!pwCol) return next(new AppError('Server misconfiguration', 500));

    const result = await pool.query(
      `SELECT ${pwCol} as password_value FROM users WHERE id = $1`,
      [req.user.id]
    );

    if (result.rows.length === 0) return next(new AppError('User not found', 404));

    if (!result.rows[0].password_value) {
      return next(new AppError('Your account uses social login. Password change is not available.', 400));
    }

    const isMatch = await bcrypt.compare(currentPassword, result.rows[0].password_value);
    if (!isMatch) {
      return next(new AppError('Current password is incorrect', 401));
    }

    const salt = await bcrypt.genSalt(10);
    const hashed = await bcrypt.hash(newPassword, salt);
    await pool.query(`UPDATE users SET ${pwCol} = $1 WHERE id = $2`, [hashed, req.user.id]);

    res.json({ success: true, message: 'Password changed successfully' });
  } catch (error) {
    next(error);
  }
});

// @route   POST /api/auth/forgot-password
// @desc    Send OTP code to email for password reset
// @access  Public
router.post('/forgot-password', [
  body('email').isEmail().withMessage('Valid email is required')
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { email } = req.body;

    // Check if user exists
    const userResult = await pool.query('SELECT id, email FROM users WHERE email = $1', [email]);
    
    if (userResult.rows.length === 0) {
      // Don't reveal if user exists or not for security
      return res.json({ success: true, message: 'If an account exists, a reset code has been sent to your email' });
    }

    // Generate OTP code
    const code = generateOtpCode();
    
    // Delete any existing reset codes for this email
    try {
      await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [email, 'reset-password']);
    } catch (delErr) {
      console.warn('[AUTH] Failed to delete existing reset codes for', email, delErr.message || delErr);
    }

    // Store OTP with reset-password purpose
    await pool.query(
      `INSERT INTO otp_codes (email, code, purpose, expires_at, created_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes', NOW())`,
      [email, code, 'reset-password']
    );

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[AUTH] Password reset OTP for: ${email} | Code: ${code}`);
    }

    // Send reset code via email (await to catch errors immediately)
    let emailSent = false;
    try {
      const emailResult = await sendOtpEmail(email, code, 'reset-password');
      if (emailResult.ok) {
        emailSent = true;
      } else if (emailResult.skipped) {
        console.warn(`[AUTH] Email sending skipped (SendGrid not configured)`);
      } else {
        console.error(`[AUTH] Failed to send password reset email to ${email}`);
        if (emailResult.error) {
          console.error(`[AUTH] Error: ${emailResult.error.message || emailResult.error}`);
        }
      }
    } catch (err) {
      console.error('[AUTH] Error sending password reset OTP:', err.message || err);
      if (err.response) {
        console.error('[AUTH] SendGrid response:', err.response.body);
      }
    }

    res.json({ success: true, message: 'If an account exists, a reset code has been sent to your email' });
  } catch (error) {
    next(error);
  }
});

// @route   POST /api/auth/reset-password
// @desc    Reset password using OTP code
// @access  Public
router.post('/reset-password', [
  body('email').isEmail().withMessage('Valid email is required'),
  body('code').notEmpty().withMessage('OTP code is required'),
  body('newPassword').isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
], async (req, res, next) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { email, code, newPassword } = req.body;

    // Verify OTP code
    const otpResult = await pool.query(
      `SELECT * FROM otp_codes WHERE email = $1 AND code = $2 AND purpose = $3 AND expires_at > NOW()`,
      [email, code, 'reset-password']
    );

    if (otpResult.rows.length === 0) {
      return next(new AppError('Invalid or expired reset code', 400));
    }

    // Find user
    const userResult = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    
    if (userResult.rows.length === 0) {
      return next(new AppError('User not found', 404));
    }

    const user = userResult.rows[0];

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    // Update password (detect which column to use)
    const pwCol = await detectPasswordColumn();
    if (!pwCol) {
      return next(new AppError('Server misconfiguration: no password column found', 500));
    }

    await pool.query(
      `UPDATE users SET ${pwCol} = $1 WHERE id = $2`,
      [hashedPassword, user.id]
    );

    // Delete used OTP code
    await pool.query('DELETE FROM otp_codes WHERE email = $1 AND purpose = $2', [email, 'reset-password']);

    res.json({ success: true, message: 'Password reset successfully' });
  } catch (error) {
    next(error);
  }
});

// ===== Google OAuth Routes =====

// The browser flow ends by redirecting to CLIENT_URL, which the mobile app can
// never receive. Native clients instead pass ?redirect_uri=<app-scheme URL> to
// /google; we stash it against a random `state` (the only value Google carries
// through the round trip, which doubles as CSRF protection) and redirect there
// instead. The auth code itself is still exchanged over POST /google/exchange,
// so no token ever travels in a URL.
const oauthRedirectStore = new Map();
const OAUTH_REDIRECT_TTL_MS = 10 * 60 * 1000;

// Production only allows the app's own scheme. `exp://` and `exp+<slug>://` are
// how Expo Go addresses a project on the dev machine, so they stay dev-only.
const MOBILE_REDIRECT_SCHEMES = process.env.NODE_ENV === 'production'
  ? ['veriboard://']
  : ['veriboard://', 'exp://', 'exp+veriboard-mobile://'];

function isAllowedMobileRedirect(uri) {
  return typeof uri === 'string'
    && uri.length <= 512
    && MOBILE_REDIRECT_SCHEMES.some((scheme) => uri.startsWith(scheme));
}

function storeMobileRedirect(redirectUri) {
  const state = crypto.randomBytes(16).toString('hex');
  oauthRedirectStore.set(state, { redirectUri, expiresAt: Date.now() + OAUTH_REDIRECT_TTL_MS });
  setTimeout(() => oauthRedirectStore.delete(state), OAUTH_REDIRECT_TTL_MS).unref?.();
  return state;
}

function peekMobileRedirect(state) {
  const entry = oauthRedirectStore.get(state);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    oauthRedirectStore.delete(state);
    return null;
  }
  return entry.redirectUri;
}

function consumeMobileRedirect(state) {
  const redirectUri = peekMobileRedirect(state);
  if (redirectUri) oauthRedirectStore.delete(state); // single-use
  return redirectUri;
}

// Deep links look like `exp://10.0.0.2:8081/--/auth/callback`, which may already
// carry a query string — append rather than assume we own the `?`.
function withParams(base, params) {
  const query = new URLSearchParams(params).toString();
  return `${base}${base.includes('?') ? '&' : '?'}${query}`;
}

// Initiate Google OAuth flow
router.get('/google', (req, res, next) => {
  const { redirect_uri: redirectUri } = req.query;

  if (redirectUri && !isAllowedMobileRedirect(redirectUri)) {
    return next(new AppError('Unsupported redirect_uri', 400));
  }

  passport.authenticate('google', {
    scope: ['profile', 'email'],
    session: false,
    ...(redirectUri ? { state: storeMobileRedirect(redirectUri) } : {}),
  })(req, res, next);
});

// Google OAuth callback - generates auth code instead of JWT
router.get('/google/callback',
  (req, res, next) => {
    // Every failure path has to land somewhere the client can read, so mobile
    // requests get their deep link back instead of the web login page.
    const failed = (reason) => {
      const mobileRedirect = consumeMobileRedirect(req.query.state);
      const base = mobileRedirect || `${process.env.CLIENT_URL || 'http://localhost:3000'}/auth/login`;
      return res.redirect(withParams(base, { error: reason }));
    };

    passport.authenticate('google', { session: false }, (err, user, info) => {
      if (err) {
        console.error('Passport authentication error:', err);
        return failed('passport_error');
      }

      if (!user) {
        console.error('No user returned from passport');
        return failed('no_user');
      }

      req.user = user;
      next();
    })(req, res, next);
  },
  async (req, res) => {
    const mobileRedirect = consumeMobileRedirect(req.query.state);
    const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000';

    try {
      // Check if this is a new user who needs to complete registration
      if (req.user.isNewUser) {
        // Generate code for profile completion
        const profileCode = crypto.randomBytes(32).toString('hex');

        // Store Google profile data
        storeGoogleProfile(profileCode, {
          googleId: req.user.googleId,
          email: req.user.email,
          name: req.user.name,
          profilePicture: req.user.profilePicture
        });

        // Redirect to profile completion page
        if (mobileRedirect) {
          // The app has no page to read the profile from, so the details it
          // needs to prefill the form ride along with the code.
          return res.redirect(withParams(mobileRedirect, {
            profileCode,
            email: req.user.email || '',
            name: req.user.name || '',
          }));
        }
        return res.redirect(`${clientUrl}/auth/complete-profile?code=${profileCode}`);
      }

      // Existing user - generate auth code
      const authCode = crypto.randomBytes(32).toString('hex');

      // Store auth code with user data temporarily (5 min TTL)
      storeAuthCode(authCode, req.user.id, {
        email: req.user.email,
        accountType: req.user.account_type || req.user.accountType || 'candidate'
      });

      // Redirect to frontend with authorization code (not JWT)
      if (mobileRedirect) {
        return res.redirect(withParams(mobileRedirect, { code: authCode }));
      }
      res.redirect(`${clientUrl}/auth/callback?code=${authCode}`);
    } catch (error) {
      console.error('Google OAuth callback error:', error);
      const base = mobileRedirect || `${clientUrl}/auth/login`;
      res.redirect(withParams(base, { error: 'auth_failed' }));
    }
  }
);

// Exchange authorization code for JWT token
router.post('/google/exchange',
  [
    body('code').notEmpty().withMessage('Authorization code is required')
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { code } = req.body;

      // Retrieve and validate auth code
      const authData = retrieveAuthCode(code);
      
      if (!authData) {
        return next(new AppError('Invalid or expired authorization code', 400));
      }

      // Fetch fresh user data from database
      const userResult = await pool.query(
        'SELECT id, email, account_type, name, is_pro, plan_tier FROM users WHERE id = $1',
        [authData.userId]
      );

      if (userResult.rows.length === 0) {
        return next(new AppError('User not found', 404));
      }

      const user = userResult.rows[0];

      // Generate JWT token using the helper with consistent structure
      const token = generateToken(user.id, {
        email: user.email,
        accountType: user.account_type || 'candidate'
      });

      // Return token and user data via POST response
      res.json({
        success: true,
        token,
        user: {
          id: user.id,
          email: user.email,
          accountType: user.account_type,
          name: user.name,
          role: user.account_type,
          isPro: !!user.is_pro,
        planTier: user.plan_tier || 'free',
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// Complete Google OAuth registration for new users
router.post('/google/complete-registration',
  [
    body('code').notEmpty().withMessage('Profile code is required'),
    body('accountType').isIn(['candidate', 'company']).withMessage('Account type must be candidate or company'),
    body('name').optional().trim()
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { code, accountType, name } = req.body;

      // Retrieve Google profile data
      const profileData = retrieveGoogleProfile(code);
      
      if (!profileData) {
        return next(new AppError('Invalid or expired profile code', 400));
      }

      // Use provided name or fallback to Google name
      const userName = name && name.trim() ? name.trim() : profileData.name;

      // Check if user with this email already exists
      const existingUser = await pool.query(
        'SELECT id FROM users WHERE email = $1',
        [profileData.email]
      );

      if (existingUser.rows.length > 0) {
        deleteGoogleProfile(code);
        return next(new AppError('User with this email already exists', 409));
      }

      // Create user (with null password for OAuth-only users)
      let insertResult;
      try {
        insertResult = await pool.query(
          `INSERT INTO users (email, google_id, name, profile_picture, account_type, is_verified, password, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           RETURNING *`,
          [
            profileData.email,
            profileData.googleId,
            userName,
            profileData.profilePicture,
            accountType,
            true,
            null
          ]
        );
      } catch (error) {
        // Handle race condition on email uniqueness
        if (error.code === '23505' || error.constraint === 'users_email_key') {
          deleteGoogleProfile(code);
          return next(new AppError('User with this email already exists', 409));
        }
        throw error;
      }

      const newUser = insertResult.rows[0];

      // Create profile based on account type
      if (accountType === 'candidate') {
        await pool.query(
          'INSERT INTO candidates (user_id, full_name, avatar_url, created_at) VALUES ($1, $2, $3, NOW())',
          [newUser.id, userName, profileData.profilePicture]
        );
      } else if (accountType === 'company') {
        // Create company profile with basic info
        const companySlug = userName.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now();
        await pool.query(
          'INSERT INTO companies (user_id, name, slug, logo_url, created_at) VALUES ($1, $2, $3, $4, NOW())',
          [newUser.id, userName, companySlug, profileData.profilePicture]
        );
      }

      // Delete the profile code after successful registration
      deleteGoogleProfile(code);

      // Generate JWT token
      const token = generateToken(newUser.id, {
        email: newUser.email,
        accountType: newUser.account_type
      });

      // Return token and user data
      res.json({
        success: true,
        token,
        user: {
          id: newUser.id,
          email: newUser.email,
          accountType: newUser.account_type,
          name: newUser.name,
          role: newUser.account_type,
          isPro: !!newUser.is_pro,
          planTier: newUser.plan_tier || 'free',
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

// ===== LinkedIn OAuth Routes (OpenID Connect — no passport) =====

// Short-lived store of valid OAuth state values to prevent CSRF on the callback.
const linkedinStateStore = new Map();
const STATE_TTL_MS = 10 * 60 * 1000;
function storeLinkedinState(state) {
  linkedinStateStore.set(state, Date.now() + STATE_TTL_MS);
  setTimeout(() => linkedinStateStore.delete(state), STATE_TTL_MS);
}
function consumeLinkedinState(state) {
  if (!state) return false;
  const expiresAt = linkedinStateStore.get(state);
  if (!expiresAt) return false;
  linkedinStateStore.delete(state); // single-use
  return expiresAt > Date.now();
}

router.get('/linkedin', (req, res) => {
  const clientId = process.env.LINKEDIN_CLIENT_ID;
  if (!clientId) {
    return res.status(503).json({ success: false, message: 'LinkedIn login not configured' });
  }

  const state = crypto.randomBytes(16).toString('hex');
  storeLinkedinState(state);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: process.env.LINKEDIN_REDIRECT_URI,
    scope: 'openid profile email',
    state,
  });

  res.redirect(`https://www.linkedin.com/oauth/v2/authorization?${params}`);
});

router.get('/linkedin/callback', async (req, res) => {
  const clientUrl = process.env.CLIENT_URL || 'http://localhost:3000';

  try {
    const { code, error, state } = req.query;
    if (error || !code) {
      return res.redirect(`${clientUrl}/auth/login?error=linkedin_auth_failed`);
    }

    // CSRF protection: state must match a value we issued in /linkedin
    if (!consumeLinkedinState(state)) {
      console.warn('[LinkedIn OAuth] Invalid or missing state — rejecting callback');
      return res.redirect(`${clientUrl}/auth/login?error=linkedin_invalid_state`);
    }

    // Exchange code for access token
    const tokenRes = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: process.env.LINKEDIN_CLIENT_ID,
        client_secret: process.env.LINKEDIN_CLIENT_SECRET,
        redirect_uri: process.env.LINKEDIN_REDIRECT_URI,
      }),
    });

    if (!tokenRes.ok) {
      console.error('LinkedIn token exchange failed:', await tokenRes.text());
      return res.redirect(`${clientUrl}/auth/login?error=linkedin_token_failed`);
    }

    const { access_token } = await tokenRes.json();

    // Fetch user profile from OpenID Connect userinfo endpoint
    const profileRes = await fetch('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    if (!profileRes.ok) {
      console.error('LinkedIn userinfo failed:', await profileRes.text());
      return res.redirect(`${clientUrl}/auth/login?error=linkedin_profile_failed`);
    }

    const profile = await profileRes.json();
    const linkedinId = profile.sub;
    const email = profile.email;
    const name = profile.name || [profile.given_name, profile.family_name].filter(Boolean).join(' ') || 'Unknown';
    const picture = profile.picture || null;

    if (!email) {
      return res.redirect(`${clientUrl}/auth/login?error=linkedin_no_email`);
    }

    // Check if user exists with this LinkedIn ID
    let userResult = await pool.query('SELECT * FROM users WHERE linkedin_id = $1', [linkedinId]);

    if (userResult.rows.length > 0) {
      const user = userResult.rows[0];
      const authCode = crypto.randomBytes(32).toString('hex');
      storeAuthCode(authCode, user.id, {
        email: user.email,
        accountType: user.account_type || 'candidate',
      });
      return res.redirect(`${clientUrl}/auth/callback?code=${authCode}`);
    }

    // Check if user exists with same email
    userResult = await pool.query('SELECT * FROM users WHERE email = $1', [email]);

    if (userResult.rows.length > 0) {
      const user = userResult.rows[0];
      await pool.query(
        'UPDATE users SET linkedin_id = $1, profile_picture = COALESCE(profile_picture, $2) WHERE id = $3',
        [linkedinId, picture, user.id]
      );
      const authCode = crypto.randomBytes(32).toString('hex');
      storeAuthCode(authCode, user.id, {
        email: user.email,
        accountType: user.account_type || 'candidate',
      });
      return res.redirect(`${clientUrl}/auth/callback?code=${authCode}`);
    }

    // New user — redirect to complete profile
    const profileCode = crypto.randomBytes(32).toString('hex');
    storeLinkedinProfile(profileCode, { linkedinId, email, name, profilePicture: picture });
    res.redirect(`${clientUrl}/auth/complete-profile?code=${profileCode}&provider=linkedin`);
  } catch (err) {
    console.error('LinkedIn OAuth callback error:', err);
    res.redirect(`${clientUrl}/auth/login?error=auth_failed`);
  }
});

router.post('/linkedin/complete-registration',
  [
    body('code').notEmpty().withMessage('Profile code is required'),
    body('accountType').isIn(['candidate', 'company']).withMessage('Account type must be candidate or company'),
    body('name').optional().trim()
  ],
  async (req, res, next) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      const { code, accountType, name } = req.body;
      const profileData = retrieveLinkedinProfile(code);

      if (!profileData) {
        return next(new AppError('Invalid or expired profile code', 400));
      }

      const userName = name && name.trim() ? name.trim() : profileData.name;

      const existingUser = await pool.query(
        'SELECT id FROM users WHERE email = $1',
        [profileData.email]
      );

      if (existingUser.rows.length > 0) {
        deleteLinkedinProfile(code);
        return next(new AppError('User with this email already exists', 409));
      }

      let insertResult;
      try {
        insertResult = await pool.query(
          `INSERT INTO users (email, linkedin_id, name, profile_picture, account_type, is_verified, password, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           RETURNING *`,
          [
            profileData.email,
            profileData.linkedinId,
            userName,
            profileData.profilePicture,
            accountType,
            true,
            null
          ]
        );
      } catch (error) {
        if (error.code === '23505' || error.constraint === 'users_email_key') {
          deleteLinkedinProfile(code);
          return next(new AppError('User with this email already exists', 409));
        }
        throw error;
      }

      const newUser = insertResult.rows[0];

      if (accountType === 'candidate') {
        await pool.query(
          'INSERT INTO candidates (user_id, full_name, avatar_url, created_at) VALUES ($1, $2, $3, NOW())',
          [newUser.id, userName, profileData.profilePicture]
        );
      } else if (accountType === 'company') {
        const companySlug = userName.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now();
        await pool.query(
          'INSERT INTO companies (user_id, name, slug, logo_url, created_at) VALUES ($1, $2, $3, $4, NOW())',
          [newUser.id, userName, companySlug, profileData.profilePicture]
        );
      }

      deleteLinkedinProfile(code);

      const token = generateToken(newUser.id, {
        email: newUser.email,
        accountType: newUser.account_type
      });

      res.json({
        success: true,
        token,
        user: {
          id: newUser.id,
          email: newUser.email,
          accountType: newUser.account_type,
          name: newUser.name,
          role: newUser.account_type,
          isPro: !!newUser.is_pro,
          planTier: newUser.plan_tier || 'free',
        }
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;