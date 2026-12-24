import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { db, MONGO } from './db.js';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

export function signToken(user) {
  return jwt.sign({ id: user.id, role: user.role, name: user.name }, SECRET, { expiresIn: '30d' });
}

export function verifyToken(token) {
  try { return jwt.verify(token, SECRET); } catch { return null; }
}

export function publicUser(u) {
  if (!u) return null;
  const { password_hash, ...rest } = u;
  return rest;
}

// Administrator sign-in. This repository is public, so no password is ever kept in the code. The admin
// chooses one on /admin-setup.html with a one-time code; only the code's fingerprint is here, and it stops
// working once a password is set. If the password is lost, set ADMIN_PASSWORD (12+ characters) on the
// server and redeploy: it then replaces the chosen one.
export const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'admin@locallink.app').trim().toLowerCase();
export const FROM_TURSO = process.env.COPY_FROM_TURSO === '1';
const SETUP_CODE_SHA256 = process.env.ADMIN_SETUP_SHA256 || '6324d68e5fcaafec9390e9d6ce294adff8bad6dd35c06f250e606d2f5c1d0f46';
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();
const isAdmin = (u) => u.role === 'admin' || u.role === 'super_admin';
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();

export function adminSetup(code, password) {
  const fail = (status, error) => ({ status, error });
  if (!MONGO || FROM_TURSO || !crypto.timingSafeEqual(sha(code || ''), Buffer.from(SETUP_CODE_SHA256, 'hex'))) return fail(403, 'This setup link is not valid.');
  const admin = db.prepare("SELECT * FROM users WHERE email=? AND role='super_admin'").get(ADMIN_EMAIL);
  if (!admin || admin.password_hash) return fail(410, 'The admin password has already been set. Please sign in.');
  const pw = String(password || '');
  if (pw.length < 8 || pw.length > 72) return fail(400, 'Use 8 to 72 characters.');
  if (/^(password|admin|locallink|local link|12345678)\d*$/i.test(pw)) return fail(400, 'That password is too easy to guess. Please choose another.');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(pw, 10), admin.id);
  return { status: 200, email: ADMIN_EMAIL };
}

export function login(identifier, password) {
  const id = String(identifier || '').trim();
  // phones may be stored as "+91XXXXXXXXXX" (partner registration) or as typed; accept any of those forms
  const digits = id.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  const forms = /^\d{10}$/.test(digits) ? [id, digits, '+91' + digits, '91' + digits] : [id];
  const user = db.prepare(`SELECT * FROM users WHERE email = ? OR phone IN (${forms.map(() => '?').join(',')})`).get(id.toLowerCase(), ...forms);
  if (!user) return null;
  if (isAdmin(user)) {
    if (ADMIN_PASSWORD.length >= 12 && user.email === ADMIN_EMAIL) return crypto.timingSafeEqual(sha(String(password || '').trim()), sha(ADMIN_PASSWORD)) ? user : null;
    if (MONGO && !FROM_TURSO && password === 'password') return null; // the old demo password is public
  }
  if (!bcrypt.compareSync(String(password || ''), user.password_hash || '')) return null;
  return user;
}

// Attaches req.user if a valid token is present (never throws)
export function attachUser(req, _res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  const payload = token ? verifyToken(token) : null;
  req.user = payload ? db.prepare('SELECT * FROM users WHERE id = ?').get(payload.id) : null;
  next();
}

export function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Login required' });
  next();
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Login required' });
    const ok = roles.includes(req.user.role) || req.user.role === 'super_admin';
    if (!ok) return res.status(403).json({ error: 'You do not have permission to do this.' });
    next();
  };
}
