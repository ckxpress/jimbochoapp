/**
 * Which publisher an address names, and every spelling of it. The table is
 * made by tools/d1/publishers.js; the rules are tools/publishers/names.js.
 */
import ScopePath from '../../site/scope-path.js';

const all = (env, sql, ...params) => env.DB.prepare(sql).bind(...params).all().then((r) => r.results || []);

const orNone = (err) => {
  if (/no such table/.test(String(err && err.message))) return [];
  throw err;
};

// Bindings D1 takes in one query, less those the rest of it needs. The most
// spellings a publisher has is about a dozen.
const NAMES_MAX = 90;

/**
 * { name, names, total, near }, or null. `total` is null for a publisher added
 * since the table was last made, and `near` are six of about its size.
 */
export async function findPublisher(env, key) {
  const [hit] = await all(env, 'SELECT main, total FROM publishers WHERE slug = ? LIMIT 1', key).catch(orNone);
  if (!hit) {
    // Not in the table yet. The address has dashes where the name may have spaces.
    const names = [...new Set([key, key.replace(/-/g, ' ')])].filter((n) => !ScopePath.isPlaceholder(n));
    if (!names.length) return null;
    const [book] = await all(env,
      'SELECT publisher FROM books WHERE publisher IN (' + names.map(() => '?').join(',') + ') LIMIT 1', ...names);
    return book ? { name: book.publisher, names: [book.publisher], total: null, near: [] } : null;
  }
  const { main, total } = hit;
  const [names, below, above] = await Promise.all([
    all(env, 'SELECT name FROM publishers WHERE main = ? LIMIT ' + NAMES_MAX, main),
    all(env, 'SELECT name FROM publishers WHERE name = main AND (total, name) < (?, ?) ORDER BY total DESC, name DESC LIMIT 3', total, main),
    all(env, 'SELECT name FROM publishers WHERE name = main AND (total, name) > (?, ?) ORDER BY total, name LIMIT 3', total, main),
  ]);
  return {
    name: main,
    // The main one first: it is the one shown on the filter.
    names: [main, ...names.map((r) => r.name).filter((n) => n !== main)],
    total,
    near: [...above.reverse(), ...below].map((r) => r.name),
  };
}

/** Every publisher with at least `min` books, as [name, total, other names]. */
export async function listPublishers(env, min) {
  const rows = await all(env, 'SELECT name, main, total FROM publishers WHERE total >= ? ORDER BY main, name', min);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.main)) out.set(r.main, [r.main, r.total, []]);
    if (r.name !== r.main) out.get(r.main)[2].push(r.name);
  }
  return [...out.values()];
}
