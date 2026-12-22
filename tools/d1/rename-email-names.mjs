/**
 * Prints the SQL that gives a random display name to members who still have
 * the one made from their email address, as everyone did until 22 Dec 2026.
 * Their public page shows it.
 *
 *   node tools/d1/rename-email-names.mjs > rename.sql
 *
 * Run on every Worker deploy, but it renames a member at most once. Left
 * alone: anyone with another name, and anyone who changed their name to this
 * one themselves. Each change is in `revisions` with the name before it, so it
 * can be put back.
 */
import { PLACES, NATURE } from '../../workers/search/display-name.js';

// The words are ours and hold no quotes.
const pick = (list) => `json_extract('${JSON.stringify(list)}', '$[' || abs(random() % ${list.length}) || ']')`;
const name = `${pick(PLACES)} || '的' || ${pick(NATURE)}`;

process.stdout.write(`
INSERT INTO revisions (uid, action, target, before, after, at)
  SELECT 'system', 'user.rename', 'user:' || uid, json_object('name', name), json_object('name', ${name}),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM users u
  WHERE created_at < '2026-12-23'
    AND instr(email, '@') > 1
    AND name = substr(substr(email, 1, instr(email, '@') - 1), 1, 40)
    AND NOT EXISTS (
      SELECT 1 FROM revisions r WHERE r.target = 'user:' || u.uid
        AND (r.action = 'user.rename' OR (r.action = 'user.update'
          AND json_extract(r.after, '$.name') = u.name AND json_extract(r.before, '$.name') <> u.name)));

UPDATE users SET name = (
    SELECT json_extract(r.after, '$.name') FROM revisions r
    WHERE r.target = 'user:' || users.uid AND r.action = 'user.rename')
  WHERE EXISTS (
    SELECT 1 FROM revisions r WHERE r.target = 'user:' || users.uid AND r.action = 'user.rename'
      AND json_extract(r.before, '$.name') = users.name)
    AND NOT EXISTS (
      SELECT 1 FROM revisions r WHERE r.target = 'user:' || users.uid AND r.action = 'user.update'
        AND json_extract(r.after, '$.name') = users.name AND json_extract(r.before, '$.name') <> users.name);
`);
