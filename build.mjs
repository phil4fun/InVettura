// Prepara dist/worker.js: il ponte (worker/worker.js) con dentro i file dell'app (cartella app/).
// Uso: node build.mjs   — lo esegue anche Cloudflare a ogni pubblicazione (vedi wrangler.toml).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const FILES = [
  ['/index.html', 'app/index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'app/app.js', 'text/javascript; charset=utf-8'],
  ['/sw.js', 'app/sw.js', 'text/javascript; charset=utf-8'],
  ['/manifest.webmanifest', 'app/manifest.webmanifest', 'application/manifest+json'],
  ['/icon-192.png', 'app/icone/icon-192.png', 'image/png', 'public, max-age=604800'],
  ['/icon-512.png', 'app/icone/icon-512.png', 'image/png', 'public, max-age=604800'],
  ['/apple-touch-icon.png', 'app/icone/apple-touch-icon.png', 'image/png', 'public, max-age=604800'],
];

const files = {};
for (const [url, path, type, cache] of FILES) {
  const e = { type };
  if (type.startsWith('image/')) { e.b64 = true; e.body = readFileSync(path).toString('base64'); }
  else e.body = readFileSync(path, 'utf8');
  if (cache) e.cache = cache;
  files[url] = e;
}

const MARK = 'const FILES = __FILES__;';
const src = readFileSync('worker/worker.js', 'utf8');
if (!src.includes(MARK)) throw new Error('segnaposto ' + MARK + ' non trovato in worker/worker.js');
const out = src.replace(MARK, () => 'const FILES = ' + JSON.stringify(files) + ';');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/worker.js', out);
console.log('dist/worker.js pronto (' + Math.round(out.length / 1024) + ' KB)');
