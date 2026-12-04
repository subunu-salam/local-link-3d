import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { db } from './db.js';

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

export function login(identifier, password) {
  const id = String(identifier || '').trim();
  // phones may be stored as "+91XXXXXXXXXX" (partner registration) or as typed; accept any of those forms
  const digits = id.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  const forms = /^\d{10}$/.test(digits) ? [id, digits, '+91' + digits, '91' + digits] : [id];
  const user = db.prepare(`SELECT * FROM users WHERE email = ? OR phone IN (${forms.map(() => '?').join(',')})`).get(id.toLowerCase(), ...forms);
  if (!user) return null;
  if (!bcrypt.compareSync(password, user.password_hash)) return null;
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
