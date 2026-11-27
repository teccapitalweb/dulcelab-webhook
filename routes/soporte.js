// ═══════════════════════════════════════════════════════════════════
// routes/soporte.js · Soporte privado miembro ↔ administración
// Réplica del buzón de ICADEM. Las rutas viven en la raíz del servicio:
//   /support/me...                       (miembro, siempre su propio uid)
//   /admin/support/conversations...      (solo correos de ADMIN_EMAILS)
// Firestore: support_conversations/{uid}/messages/{id}
// ═══════════════════════════════════════════════════════════════════

import admin from 'firebase-admin';
import { db, FieldValue } from '../config/firebase.js';
import { createSupportInbox } from '../services/support-inbox.js';
import { ADMIN_EMAILS } from './admin.js';

function bearer(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

async function verify(req) {
  const token = bearer(req);
  if (!token) throw Object.assign(new Error('Inicia sesión para continuar'), { statusCode: 401 });
  try { return await admin.auth().verifyIdToken(token); }
  catch (_) { throw Object.assign(new Error('Tu sesión expiró. Vuelve a iniciar sesión.'), { statusCode: 401 }); }
}

// El uid sale SIEMPRE del token firmado, nunca del navegador.
async function requireUser(req) {
  return verify(req);
}

async function requireAdmin(req) {
  const decoded = await verify(req);
  const email = String(decoded.email || '').toLowerCase();
  if (!ADMIN_EMAILS.map(e => e.toLowerCase()).includes(email)) {
    throw Object.assign(new Error('No autorizado: no es administrador'), { statusCode: 403 });
  }
  return decoded;
}

export function installSoporte(app) {
  const inbox = createSupportInbox({ db, auth: admin.auth(), FieldValue, requireAdmin, requireUser });
  inbox.install(app);
  return inbox;
}
