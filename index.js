// ═══════════════════════════════════════════════════════════════════
// DulceLab Food VIP · Webhook Stripe + cron NewsData
// Entry point: arma Express, carga rutas, programa cron, escucha.
//
//   config/    · inicialización de servicios externos
//   services/  · lógica de negocio (Stripe, Firestore, NewsData, email)
//   routes/    · endpoints HTTP
//
// Cuenta Stripe COMPARTIDA (misma cuenta que BioNova/IMDIIL/etc) → filtro metadata.source === 'dulcelab'.
// Ver README.md para deploy en Railway.
// ═══════════════════════════════════════════════════════════════════

import express from 'express';
import cors from 'cors';
import cron from 'node-cron';

// Validar env vars ANTES de inicializar nada
import { validateEnv, env } from './config/env.js';
validateEnv();

// Inicializar servicios externos (imports con side-effects)
import './config/firebase.js';
import './config/stripe.js';

// Routes
import stripeRoutes from './routes/stripe.js';
import regaloRoutes from './routes/regalo.js';
import bibliotecaRoutes from './routes/biblioteca.js';
import membershipRoutes from './routes/membership.js';
import newsRoutes from './routes/news.js';
import healthRoutes from './routes/health.js';
import adminRoutes from './routes/admin.js';
import bunnyRoutes from './routes/bunny.js';
import certificadosRoutes from './routes/certificados.js';
import materialesRoutes from './routes/materiales.js';
import encuestaRoutes from './routes/encuesta.js';
import metricasRoutes from './routes/metricas.js';
import correosRoutes from './routes/correos.js';
import resenasRoutes from './routes/resenas.js';
import { procesarSecuencia } from './services/secuencia-correos.js';
import directorioRoutes from './routes/directorio.js';
import { installSoporte } from './routes/soporte.js';

// Cron
import { syncNewsData } from './services/news.js';

const app = express();
// MODIFICADO (revisión de seguridad): "origin: true" refleja cualquier
// Origin que mande el caller — en la práctica es CORS abierto para todas
// las rutas, incluidas las de admin/Stripe. Se restringe al origen real
// del panel (vip-panel.html / vip-admin.html viven en el mismo dominio).
// MODIFICADO: se agrega publicSiteUrl (dulcelabfood.com) porque la encuesta
// de /api/encuesta la contesta cualquier visitante del landing, no solo
// gente logueada en el panel VIP. Las demás rutas (admin, stripe, etc.)
// siguen protegidas por su propia verificación de token, no por CORS.
const ALLOWED_ORIGINS = [env.panelUrl, env.publicSiteUrl, 'https://www.dulcelabfood.com'];
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error('CORS: origen no permitido'));
  },
  credentials: true
}));

// IMPORTANTE: /stripe va PRIMERO porque /stripe/webhook necesita raw body.
// El propio router maneja el raw body solo para ese endpoint.
app.use('/stripe', stripeRoutes);

// El resto sí puede usar express.json globalmente
// MODIFICADO: límite subido de 100kb (default) a 15mb — /certificados/emitir
// ahora recibe el PDF del certificado ya renderizado en base64 (~1-2MB), que
// con el límite por defecto se rechazaba con 413 antes de llegar a la ruta.
app.use(express.json({ limit: '15mb' }));
app.use('/membership', membershipRoutes);
app.use('/noticias', newsRoutes);
app.use('/admin', adminRoutes);
app.use('/api/bunny', bunnyRoutes);
app.use('/api/materiales', materialesRoutes);
app.use('/api/encuesta', encuestaRoutes);
app.use('/api/metricas', metricasRoutes);
app.use('/api/correos', correosRoutes);
app.use('/api/resenas', resenasRoutes);
app.use('/api/directorio', directorioRoutes);
// Soporte privado miembro ↔ administración (/support/me..., /admin/support/...)
installSoporte(app);
app.use('/api/regalo-bienvenida', regaloRoutes);
app.use('/api/biblioteca', bibliotecaRoutes);
app.use('/certificados', certificadosRoutes);
app.use('/', healthRoutes);

// Cron: todos los días 7am CDMX (= 13:00 UTC)
cron.schedule('0 13 * * *', () => {
  console.log('⏰ Cron diario noticias · 7am CDMX');
  syncNewsData().catch(e => console.error('Cron error:', e));
}, { timezone: 'UTC' });

// Recordatorios de registro (beneficios y descuentos): se revisan cada hora, minuto 10.
cron.schedule('10 * * * *', () => {
  procesarSecuencia().catch(e => console.error('Cron secuencia de correos:', e));
}, { timezone: 'UTC' });
// Al arrancar se fija desde cuándo cuentan los registros nuevos.
setTimeout(() => { procesarSecuencia().catch(e => console.error('Secuencia de correos (arranque):', e)); }, 20000);

app.listen(env.port, () => {
  console.log(`🚀 DulceLab Food webhook listening on port ${env.port}`);
  console.log('   Endpoints:');
  console.log('     POST /stripe/webhook                · recibe eventos Stripe');
  console.log('     POST /stripe/checkout               · crea sesión Embedded Checkout');
  console.log('     GET  /stripe/session/:id            · consulta sesión');
  console.log('     POST /stripe/cancel-subscription    · cancela (fin de periodo)');
  console.log('     POST /stripe/reactivate-subscription· reactiva');
  console.log('     POST /stripe/create-billing-portal  · portal de facturación');
  console.log('     GET  /membership/:uid               · paywall');
  console.log('     POST /admin/activar-manual          · activa/regala (admin)');
  console.log('     POST /admin/cancelar-stripe         · cancela suscripción (admin)');
  console.log('     POST /admin/eliminar-miembro        · borra miembro (admin)');
  console.log('     POST /api/bunny/embed-token         · reproductor Bunny protegido');
  console.log('     POST /api/materiales/url            · url real de un material (PDF/Drive), protegida');
  console.log('     POST /api/materiales/guardar        · guarda url de un material (admin)');
  console.log('     POST /api/materiales/migrar         · migra materiales viejos a modo seguro (admin, una vez)');
  console.log('     POST /api/encuesta/responder        · guarda una respuesta de la encuesta (pública)');
  console.log('     GET  /api/encuesta/resultados       · lista respuestas para el panel (admin)');
  console.log('     POST /certificados/emitir           · genera PDF + envía por correo');
  console.log('     GET  /noticias/sync?secret=         · cron manual');
  console.log('     GET  /noticias/lista?limite=         · lista pública (admin + panel)');
  console.log('     GET  /test-correo?to=               · prueba de correo');
  console.log('     GET  /support/me · PATCH · POST /support/me/messages   · soporte privado (miembro)');
  console.log('     GET  /admin/support/conversations   · buzón privado (admin)');
  console.log('     GET  /health                        · health check');
});
