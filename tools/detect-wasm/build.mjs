#!/usr/bin/env node
// Compiles detect.ts (AssemblyScript, fetched by npx at the pinned version) and embeds the module in webSMLM.html as the
// generated line between `// ==== BEGIN detection WebAssembly block ====` and its END. Never edit the block by hand.
//
//   node tools/detect-wasm/build.mjs           # compile and embed
//   node tools/detect-wasm/build.mjs --check   # exit 1 if detect.ts changed since the embedded build (needs no compiler)
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ASC = 'assemblyscript@0.28.21';
const HERE = path.dirname(fileURLToPath(import.meta.url)), HTML = path.join(HERE, '..', '..', 'webSMLM.html');
const BEGIN = '// ==== BEGIN detection WebAssembly block ====', END = '// ==== END detection WebAssembly block ====';
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const source = fs.readFileSync(path.join(HERE, 'detect.ts'), 'utf8').replace(/\r\n/g, '\n');
const html = fs.readFileSync(HTML, 'utf8'), i = html.indexOf(BEGIN), j = html.indexOf(END);
if (i < 0 || j < i) throw new Error('webSMLM.html has no detection WebAssembly block');

if (process.argv.includes('--check')) {
  const block = html.slice(i, j), src = /sha256\(detect\.ts\): (\w+)/.exec(block)?.[1], mod = /sha256\(module\): (\w+)/.exec(block)?.[1];
  const b64 = /DETECT_WASM='([^']*)'/.exec(block)?.[1] || '';
  if (src !== sha(source)) { console.error('detect.ts changed since the embedded build: run node tools/detect-wasm/build.mjs'); process.exit(1); }
  if (mod !== sha(Buffer.from(b64, 'base64'))) { console.error('The embedded detection module does not match its checksum'); process.exit(1); }
  console.log(`Detection WebAssembly block OK: module sha256 ${mod.slice(0, 12)}`);
  process.exit(0);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'websmlm-detect-'));
try {
  fs.writeFileSync(path.join(tmp, 'detect.ts'), source);
  execFileSync('npx', ['--yes', '--package', ASC, 'asc', 'detect.ts', '-o', 'detect.wasm', '-O3', '--runtime', 'stub', '--noAssert',
    '--enable', 'simd', '--initialMemory', '1'], { cwd: tmp, stdio: 'inherit', shell: process.platform === 'win32' });
  const wasm = fs.readFileSync(path.join(tmp, 'detect.wasm'));
  const block = `${BEGIN}\n// Generated from tools/detect-wasm/detect.ts by build.mjs (${ASC}).\n// sha256(detect.ts): ${sha(source)}\n` +
    `// sha256(module): ${sha(wasm)}\nconst DETECT_WASM='${wasm.toString('base64')}';\n`;
  fs.writeFileSync(HTML, html.slice(0, i) + block + html.slice(j));
  console.log(`Embedded ${wasm.length} bytes, module sha256 ${sha(wasm).slice(0, 12)}`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
