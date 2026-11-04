// ═══════════════════════════════════════════════════════════════════
// services/resenas.js · calificaciones (1 a 5 estrellas) y comentarios al terminar un curso
//   resenas/{uid}_{cursoId}  → una por persona y curso (si vuelve a calificar, se actualiza)
// Solo las ve el admin. Se escribe desde el servidor, así no hace falta abrir nada en las reglas de Firestore.
// ═══════════════════════════════════════════════════════════════════

import { db, FieldValue } from '../config/firebase.js';
import { getMembership } from './firestore.js';

const COL = 'resenas';
const limpiar = (t, n) => String(t == null ? '' : t).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);

// Solo puede calificar quien tiene membresía y de verdad terminó el curso (todas sus clases vistas).
export async function guardarResena({ uid, email, nombre, cursoId, estrellas, comentario }) {
  const e = Number(estrellas);
  if (!Number.isInteger(e) || e < 1 || e > 5) return { error: 'estrellas-invalidas' };
  const id = limpiar(cursoId, 160);
  if (!id) return { error: 'falta-curso' };

  const m = await getMembership(uid);
  if (!m.activa) return { error: 'membresia-requerida', status: 403 };

  const cursoDoc = await db.collection('cursos').doc(id).get();
  if (!cursoDoc.exists) return { error: 'curso-no-encontrado', status: 404 };
  const curso = cursoDoc.data() || {};
  const sesiones = Array.isArray(curso.sesiones) ? curso.sesiones : [];

  const prog = await db.collection('progreso').doc(uid).get();
  const vistas = (((prog.exists ? prog.data() : {}).clases || {})[id] || {}).clasesVistas || [];
  const completo = sesiones.length > 0 && sesiones.every((s, i) => vistas.includes((s && s.numero) || (i + 1)));
  if (!completo) return { error: 'curso-incompleto', status: 409 };

  const ref = db.collection(COL).doc(`${uid}_${id}`);
  const previa = await ref.get();
  await ref.set({
    uid, cursoId: id, cursoTitulo: limpiar(curso.titulo, 200),
    estrellas: e, comentario: limpiar(comentario, 600),
    nombre: limpiar(nombre, 80), email: limpiar(email, 120).toLowerCase(),
    actualizadaAt: FieldValue.serverTimestamp(),
    ...(previa.exists ? {} : { creadaAt: FieldValue.serverTimestamp() })
  }, { merge: true });
  return { ok: true, actualizada: previa.exists };
}

// Cursos que esta persona ya calificó (para no volver a preguntarle).
export async function cursosCalificados(uid) {
  const snap = await db.collection(COL).where('uid', '==', uid).get();
  return snap.docs.map((d) => d.data().cursoId);
}

// Todas las reseñas, para el panel de admin.
export async function todasLasResenas() {
  const snap = await db.collection(COL).limit(3000).get();
  const ms = (t) => (t && t.toDate ? t.toDate().getTime() : 0);
  return snap.docs.map((d) => {
    const x = d.data();
    return {
      id: d.id, cursoId: x.cursoId, cursoTitulo: x.cursoTitulo || '', estrellas: x.estrellas,
      comentario: x.comentario || '', nombre: x.nombre || '', email: x.email || '',
      fecha: ms(x.creadaAt) || ms(x.actualizadaAt)
    };
  }).sort((a, b) => b.fecha - a.fecha);
}
