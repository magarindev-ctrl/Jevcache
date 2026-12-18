import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

const pkg = JSON.parse(await readFile(resolve(rootDir, 'package.json'), 'utf8'));
const { VERSION, PLUGIN_NAME, DISPLAY_NAME } = await import('../src/config.js');

if (pkg.version !== VERSION) {
  throw new Error(`Version mismatch: package.json=${pkg.version}, src/config.js=${VERSION}`);
}

// Explicit topological module order for zero-dependency deterministic bundling.
const MODULE_ORDER = [
  'src/config.js',
  'src/storage.js',
  'src/jev-client.js',
  'src/scope.js',
  'src/lorebook.js',
  'src/diff.js',
  'src/profiler.js',
  'src/rebuilder.js',
  'src/telemetry.js',
  'src/ui.js',
  'src/main.js',
];

function stripModuleSyntax(source, filePath) {
  let code = source;
  // Remove internal relative ESM imports (single-line or multi-line).
  code = code.replace(
    /^\s*import\s+(?:[\s\S]*?)\s+from\s+['"]\.\/[^'"]+['"];?\s*$/gm,
    ''
  );
  // Reject any accidental external package imports.
  const externalImport = code.match(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/m);
  if (externalImport) {
    throw new Error(`External import not allowed in bundle (${filePath}): ${externalImport[1]}`);
  }
  // Convert exported declarations into module-scoped declarations inside the IIFE.
  code = code.replace(/^\s*export\s+default\s+/gm, '');
  code = code.replace(/^\s*export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, '');
  code = code.replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '');
  return code.trim();
}

const chunks = [];
for (const relPath of MODULE_ORDER) {
  const fullPath = resolve(rootDir, relPath);
  const raw = (await readFile(fullPath, 'utf8')).replace(/\r\n?/g, '\n');
  const stripped = stripModuleSyntax(raw, relPath);
  chunks.push(`  // ===== ${relPath} =====\n${stripped}`);
}

const header = [
  `//@name ${PLUGIN_NAME}`,
  `//@display-name ${DISPLAY_NAME} v${VERSION}`,
  `//@api 3.0`,
  `//@version ${VERSION}`,
  `//@link https://github.com/magarindev-ctrl/Jevcache GitHub`,
  `//@update-url https://raw.githubusercontent.com/magarindev-ctrl/Jevcache/main/dist/jevcache.js`,
].join('\n');

const bundle = `${header}\n\n(() => {\n  'use strict';\n\n${chunks.join('\n\n')}\n\n  if (typeof initJevcachePlugin === 'function') {\n    initJevcachePlugin();\n  }\n})();\n`;

// Verify syntax before writing.
new vm.Script(bundle, { filename: 'dist/jevcache.js' });

await mkdir(resolve(rootDir, 'dist'), { recursive: true });
const outPath = resolve(rootDir, 'dist/jevcache.js');
await writeFile(outPath, bundle, 'utf8');

const bytes = Buffer.byteLength(bundle, 'utf8');
const sha256 = createHash('sha256').update(bundle).digest('hex');
console.log(`Built dist/jevcache.js (${bytes.toLocaleString()} bytes, SHA-256 ${sha256})`);
