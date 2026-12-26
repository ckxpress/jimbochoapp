'use strict';

/** Writing to D1 in statements it accepts, for publishers.js and editions.js. */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
// D1 takes statements of up to 100 KB.
const STATEMENT_BYTES = 80000;
const STATEMENTS_PER_FILE = 25;

const lit = (v) => (typeof v === 'number' ? String(v) : "'" + String(v).replace(/'/g, "''") + "'");

/** open + values + close, as many times as their length needs. */
function batch(values, open, close) {
  const out = [];
  let part = [];
  let bytes = 0;
  const flush = () => { if (part.length) out.push(open + part.join(',') + close); part = []; bytes = 0; };
  for (const v of values) {
    if (bytes + Buffer.byteLength(v) > STATEMENT_BYTES) flush();
    part.push(v);
    bytes += Buffer.byteLength(v) + 1;
  }
  flush();
  return out;
}

/** Runs the schema file, then the statements, against the live database. */
function apply(dbName, name, schema, sql) {
  const out = path.join(ROOT, 'build', 'd1', name);
  const run = (file) => execFileSync('npx',
    ['-y', 'wrangler@4', 'd1', 'execute', dbName, '--remote', '--yes', '--file=' + file],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  run(schema);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (let i = 0; i < sql.length; i += STATEMENTS_PER_FILE) {
    const file = path.join(out, String(i / STATEMENTS_PER_FILE).padStart(4, '0') + '.sql');
    fs.writeFileSync(file, sql.slice(i, i + STATEMENTS_PER_FILE).join('\n') + '\n');
    run(file);
  }
}

module.exports = { lit, batch, apply };
