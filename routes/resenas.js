// ═══════════════════════════════════════════════════════════════════
// routes/resenas.js
//   POST /api/resenas        → (con sesión) guarda la calificación y el comentario de un curso terminado
//   GET  /api/resenas/mias   → (con sesión) ids de los cursos que ya calificó
//   GET  /api/resenas/admin  → (solo admin) todas las reseñas
// ═══════════════════════════════════════════════════════════════════

import express from 'express';
import admin from 'firebase-admin';
import { guardarResena, cursosCalificados, todasLasResenas } from '../services/resenas.js';

const router = express.Router();
const ADMIN_EMAILS = ['teccapitalweb@gmail.com'];

async function usuarioDe(req) {
  const h = req.headers.authorization || '';
  const tk = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!tk) return null;
  try { return await admin.auth().verifyIdToken(tk); } catch { return null; }
}

router.post('/', express.json({ limit: '8kb' }), async (req, res) => {
  try {
    const u = await usuarioDe(req);
    if (!u) return res.status(401).json({ error: 'sesion-requerida' });
    const b = req.body || {};
    const r = await guardarResena({ uid: u.uid, email: u.email, nombre: u.name || (u.email || '').split('@')[0], cursoId: b.cursoId, estrellas: b.estrellas, comentario: b.comentario });
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    return res.json(r);
  } catch (err) {
    console.error('❌ POST /api/resenas error:', err.message);
    return res.status(500).json({ error: 'No se pudo guardar tu reseña' });
  }
});

router.get('/mias', async (req, res) => {
  try {
    const u = await usuarioDe(req);
    if (!u) return res.status(401).json({ error: 'sesion-requerida' });
    res.set('Cache-Control', 'no-store');
    return res.json({ cursos: await cursosCalificados(u.uid) });
  } catch (err) { console.error('❌ GET /api/resenas/mias error:', err.message); return res.status(500).json({ error: 'No se pudo consultar' }); }
});

router.get('/admin', async (req, res) => {
  try {
    const u = await usuarioDe(req);
    if (!u || !ADMIN_EMAILS.includes((u.email || '').toLowerCase())) return res.status(403).json({ error: 'Solo un admin' });
    res.set('Cache-Control', 'no-store');
    return res.json({ resenas: await todasLasResenas() });
  } catch (err) { console.error('❌ GET /api/resenas/admin error:', err.message); return res.status(500).json({ error: 'No se pudieron cargar' }); }
});

export default router;
