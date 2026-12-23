#!/usr/bin/env node
// The worker envelope owns `id` (the request id: `const { id, type, ...payload } = e.data`). A message that carries its own
// `id` loses it and its reply (#1220/2: a peer that offered unsigned commits kept code trust, because the record was sent as
// { id: <peer> }). No scraper:/snap:/db:/config: message in src/ may have an `id` field, and the worker reads none.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const SRC = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src');
const files = readdirSync(SRC, { recursive: true }).filter((f) => /\.(js|svelte)$/.test(f));
const SENT = [/_?execWorker\('[a-z]+:[a-z-]+',\s*\{\s*id\b/, /type: '(scraper|snap|db|config):[a-z-]+',(?:\s*[\w]+(?:: [^,{}]+)?,)*\s*id\s*[:,}]/];
const bad = [];
for (const f of files) readFileSync(join(SRC, f), 'utf8').split('\n').forEach((l, i) => {
  if (/^\s*(\/\/|\*)/.test(l)) return;
  if (SENT.some((re) => re.test(l)) || (f.endsWith('sqlite-worker.js') && /\bpayload\.id\b/.test(l))) bad.push(`${f}:${i + 1} ${l.trim().slice(0, 140)}`);
});
const hit = (s) => SENT.some((re) => re.test(s));
const self = hit("_execWorker('scraper:code-distrust', { id, entry })") && hit("send({ type: 'scraper:code-distrust', id, entry: null })") && !hit("send({ type: 'scraper:code-distrust', peer: id, entry: null })");
if (!self) { console.error('FAIL the check does not recognise the bug it is for'); process.exit(1); }
if (bad.length) { console.error('FAIL worker messages with their own `id`:\n  ' + bad.join('\n  ')); process.exit(1); }
console.log(`ok: ${files.length} files, no worker message carries its own id`);
