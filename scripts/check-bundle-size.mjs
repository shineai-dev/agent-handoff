import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = path.join(ROOT_DIR, 'packages', 'web', 'dist', 'assets');
const MAX_GZIP_BYTES = 150 * 1024;

if (!existsSync(ASSETS_DIR)) {
  console.error(`Bundle size check failed: ${ASSETS_DIR} not found. Run "pnpm build" first.`);
  process.exit(1);
}

const assetFiles = readdirSync(ASSETS_DIR)
  .filter((name) => name.endsWith('.js') || name.endsWith('.css'))
  .sort();

if (assetFiles.length === 0) {
  console.error(`Bundle size check failed: no .js or .css assets found in ${ASSETS_DIR}.`);
  process.exit(1);
}

let totalRawBytes = 0;
let totalGzipBytes = 0;

console.log('Web bundle size summary (packages/web/dist/assets):');
for (const fileName of assetFiles) {
  const buf = readFileSync(path.join(ASSETS_DIR, fileName));
  const gzBytes = gzipSync(buf).length;
  totalRawBytes += buf.length;
  totalGzipBytes += gzBytes;
  console.log(
    `  - ${fileName}: ${(buf.length / 1024).toFixed(2)} KB raw, ${(gzBytes / 1024).toFixed(2)} KB gzip`,
  );
}

const totalGzipKb = (totalGzipBytes / 1024).toFixed(2);
const limitKb = (MAX_GZIP_BYTES / 1024).toFixed(2);
console.log(
  `Total: ${(totalRawBytes / 1024).toFixed(2)} KB raw, ${totalGzipKb} KB gzip (limit: ${limitKb} KB)`,
);

if (totalGzipBytes > MAX_GZIP_BYTES) {
  console.error(
    `Bundle size check failed: ${totalGzipBytes} gzipped bytes exceeds ${MAX_GZIP_BYTES} byte limit.`,
  );
  process.exit(1);
}

console.log('Bundle size check passed.');
