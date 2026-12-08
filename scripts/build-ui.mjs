import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function build() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'ui', 'app.js')],
    bundle: true,
    format: 'esm',
    minify: true,
    write: false,
    target: ['es2020'],
  });

  const bundledJs = result.outputFiles[0].text;
  const css = fs.readFileSync(path.join(ROOT, 'ui', 'styles.css'), 'utf8');
  const template = fs.readFileSync(path.join(ROOT, 'ui', 'template.html'), 'utf8');

  const safeJs = bundledJs.replace(/<\/script>/gi, '<\\/script>');
  const html = template
    .replace('/*__INLINE_CSS__*/', () => css)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  const distDir = path.join(ROOT, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const outPath = path.join(distDir, 'bridge-app.html');
  fs.writeFileSync(outPath, html, 'utf8');
  console.log(`Built ${outPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
