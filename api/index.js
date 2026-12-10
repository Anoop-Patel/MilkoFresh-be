/**
 * Vercel serverless entry. Vercel runs `npm run build` first (TypeScript -> dist/), then serves
 * every request through this function (see vercel.json). The app and the MongoDB connection are
 * created once per warm instance and reused.
 *
 * Demo data is NOT loaded here (it takes longer than a function may run): load it once with
 * `npm run db:seed` from your computer against the same MONGODB_URI.
 */
import { bootstrap } from '../dist/bootstrap.js';

let ready = null;

function getApp() {
  ready ??= bootstrap({ logger: true, seedIfEmpty: false })
    .then(async ({ app }) => {
      await app.ready();
      return app;
    })
    .catch((e) => {
      ready = null; // retry on the next request instead of caching the failure
      throw e;
    });
  return ready;
}

export default async function handler(req, res) {
  try {
    const app = await getApp();
    app.server.emit('request', req, res);
  } catch (e) {
    console.error(e);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    // Let the browser read this error instead of reporting a bare CORS failure
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Vary', 'Origin');
    }
    res.end(JSON.stringify({ status: 500, code: 'boot_failed', message: e instanceof Error ? e.message.split('\n')[0] : 'Server failed to start' }));
  }
}
