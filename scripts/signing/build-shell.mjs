// Only this anonymous entry and its build-time assets are eligible for offline caching.
import { build } from 'esbuild';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
const root='public/receipt-generator';
const entry='src/components/workspace/modules/receipts/generator';
await mkdir(root,{recursive:true});
const script=await build({entryPoints:[entry+'/offline-entry.tsx'], bundle:true, write:false, minify:true, jsx:'automatic',
  target:'es2020', define:{'process.env.NODE_ENV':'"production"'}});
const cssInput='src/app/globals.css';
const css=(await postcss([tailwind({optimize:true})]).process(await readFile(cssInput,'utf8'),{from:cssInput})).css;
const js=script.outputFiles[0].contents;
const version=createHash('sha256').update(js).update(css).digest('hex').slice(0,16);
const stem='/receipt-generator/static-'+version;
const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed receipt</title><link rel="stylesheet" href="'+stem+'.css"></head><body><main id="signing"></main><script defer src="'+stem+'.js"></script></body></html>';
await writeFile(root+'/static-'+version+'.js',js);
await writeFile(root+'/static-'+version+'.css',css);
await writeFile(root+'/static-'+version+'.html',html);
await writeFile(root+'/sw.js',(await readFile('scripts/signing/shell-worker.js','utf8')).replaceAll('__STEM__',stem));
