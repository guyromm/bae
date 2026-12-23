// chunk-covered.mjs: did tools/db-chunk-check.mjs read TABLE to the end, without a finding, in the last DAYS days? (#188/2)
// Usage: node tools/chunk-covered.mjs <chunk-state.json> <table> <days>
// Prints the finish time and exits 0 if so. Anything else (unfinished, a finding, too old, no state) prints nothing, exit 1.
import { readFileSync } from 'node:fs';
const [file, table, days] = process.argv.slice(2);
let s; try { s = JSON.parse(readFileSync(file, 'utf8'))[table]; } catch {}
const age = Date.now() - Date.parse(s?.finished);
const clean = s?.done === true && Array.isArray(s.corrupt) && !s.corrupt.length && s.missing && !Object.keys(s.missing).length;
if (!clean || !(age >= 0 && age <= Number(days) * 86400000)) process.exit(1);
console.log(s.finished);
