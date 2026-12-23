
/**
 * Turning what was read off a spine into books from the catalogue.
 *
 * The thing to understand here is that the recogniser does not have to be
 * right. A photographed spine is vertical text in a display face, 30 pixels
 * wide, at whatever angle the shelf was shot from, and no OCR engine small
 * enough to send to a phone reads that cleanly. What comes back is a handful
 * of correct characters in a mess of wrong ones.
 *
 * That is enough, because the catalogue is doing the recognising. 448,000
 * records indexed as overlapping bigrams means two adjacent correct
 * characters already cut the field to a few hundred, and four cut it to one.
 * So the query is not the OCR's guess at the title — it is every bigram the
 * OCR produced, ORed together, and the ranking afterwards asks which
 * candidate shares the longest unbroken run of characters with what was
 * read. A run of four is almost always the book; a run of two is a guess
 * worth showing but not worth trusting.
 *
 * This is also why the same code path serves a reader who types. Two
 * characters they can see on the spine go through exactly the same funnel as
 * two characters the engine guessed, which is what makes the manual fallback
 * fast rather than a punishment.
 */

/**
 * The bigrams and words to ask the index for.
 *
 * Ordered by the length of the run they came from, longest first, because a
 * spine's longest unbroken run of Chinese is nearly always its title and the
 * short fragments are the publisher's logotype, a series name, or noise. The
 * cap matters: each term in an FTS5 OR is its own postings list to walk, and
 * 漫 and 書 appear in tens of thousands of records, so an uncapped query from
 * a long strip is a slow query against someone else's read budget.
 *
 * @returns {string[]} lowercased, deduplicated, most promising first
 */
function scanTokens(text, cap) {
  var limit = cap === undefined ? 12 : cap;
  var segments = segmentsOf(text);

  // Longest run first, and within a run left to right.
  segments.sort(function (a, b) { return b.text.length - a.text.length; });

  var out = [];
  var seen = {};
  for (var i = 0; i < segments.length && out.length < limit; i++) {
    var seg = segments[i];
    var terms = seg.cjk ? bigrams(seg.text) : [seg.text];
    for (var j = 0; j < terms.length && out.length < limit; j++) {
      var term = terms[j];
      if (!term || seen[term]) continue;
      // A single Latin character matches most of the catalogue and tells us
      // nothing; a single CJK character would have to be a prefix search,
      // which an OR of prefix searches makes ruinous.
      if (!seg.cjk && term.length < 2) continue;
      seen[term] = true;
      out.push(term);
    }
  }
  return out;
}

/**
 * The candidate queries, narrowest window first — and a record of why the
 * app does not walk them.
 *
 * The idea was that a flat OR of every bigram is too loose: the five bigrams
 * of 寂天文化事業 ORed together match 20,000 records, because 文化 alone is
 * in thousands, so the right book is ranked somewhere inside twenty thousand
 * and may never reach the page. ANDing the bigrams *within* a sliding window
 * and ORing the windows is far more selective — a record then has to share
 * four consecutive characters, and the same text matches 266 instead of
 * 20,000. That part is true and measured.
 *
 * What is not true is that it helps. tools/scan-accuracy.js runs 150 real
 * titles through both, corrupted the way an engine corrupts them, and the
 * flat OR is better at every level of corruption and costs one request
 * instead of up to three:
 *
 *   a third of characters wrong     top 1    in the shown 8   missed
 *   narrow window first, then wider   43%           67%          26%
 *   one flat OR of every bigram       45%           75%          18%
 *
 * The 20,000 matches were real and the inference from them was wrong. bm25
 * already ranks a loose OR sensibly, rankCandidates re-sorts the rows that
 * come back, and a narrow window buys selectivity by sometimes excluding the
 * right book — which is the one error that cannot be recovered from, because
 * the reader never sees it to correct it. Being shown the book matters more
 * than being shown few books.
 *
 * So the app calls scanExpression, which is the last of these tiers. The
 * tiers stay because they are what the harness compares against, and because
 * the conclusion is a measurement rather than a law: it depends on how big
 * the catalogue is and how common its bigrams are, and both will change.
 *
 * The clause cap is measured too. Accuracy climbs to ten bigrams and stops:
 * fourteen scans 27% more matches for nothing.
 *
 * @returns {{ window: number, expr: string }[]} widest window first
 */
function scanQueries(text, options) {
  var opts = options || {};
  var maxClauses = opts.maxClauses === undefined ? 10 : opts.maxClauses;
  var segments = segmentsOf(text);

  // Longest run first: a spine’s longest unbroken run of Chinese is nearly
  // always its title, and when the clause budget runs out it should be the
  // short fragments — a logotype, a series name, noise — that are dropped.
  segments.sort(function (a, b) { return b.text.length - a.text.length; });

  var latin = [];
  segments.forEach(function (seg) {
    // A Latin word of three characters or fewer is "the", "and", a volume
    // number: it would widen every tier and narrow none.
    if (!seg.cjk && seg.text.length >= 4) latin.push(quoteTerm(seg.text));
  });

  var tiers = [];
  [4, 3, 2].forEach(function (size) {
    var clauses = [];
    var seen = {};

    for (var i = 0; i < segments.length && clauses.length < maxClauses; i++) {
      var seg = segments[i];
      if (!seg.cjk || seg.text.length < size) continue;
      for (var start = 0; start + size <= seg.text.length && clauses.length < maxClauses; start++) {
        var window = seg.text.slice(start, start + size);
        if (seen[window]) continue;
        seen[window] = true;
        var terms = bigrams(window).map(quoteTerm);
        if (!terms.length) continue;
        clauses.push(terms.length === 1 ? terms[0] : '(' + terms.join(' AND ') + ')');
      }
    }

    // Latin words ride along at every tier. They are already whole words, so
    // there is no window to slide and nothing to make them more selective.
    latin.forEach(function (term) {
      if (clauses.length < maxClauses + latin.length) clauses.push(term);
    });

    if (clauses.length) tiers.push({ window: size, expr: clauses.join(' OR ') });
  });

  return tiers;
}

/**
 * The one query the app actually sends: every bigram, ORed, capped at ten.
 *
 * See scanQueries above for why this and not the selective version.
 */
function scanExpression(text, options) {
  var tiers = scanQueries(text, options);
  return tiers.length ? tiers[tiers.length - 1].expr : '';
}

function quoteTerm(term) {
  return '"' + term.replace(/"/g, '""') + '"';
}

/**
 * Orders candidates by how much of the strip they actually explain.
 *
 * Scored on the longest unbroken run of characters shared with what was
 * read, rather than on how many bigrams matched, because the two say
 * different things. Five scattered bigrams spread across a long title is
 * usually coincidence — common characters are common. Four *consecutive*
 * characters is the title. Measured on real OCR output the run length sorts
 * the right book to the top far more often than bigram count does, and it
 * also gives the UI something honest to show a reader: "four characters
 * matched" is a claim they can check against the photograph themselves.
 *
 * @param rows   candidate records, in whatever order the index returned
 * @param text   what was read off the strip
 * @returns the same rows, best first, each with `_run` and `_confidence`
 */
function rankCandidates(rows, text) {
  var read = normalizeForRun(text);
  var scored = (rows || []).map(function (row, index) {
    var title = normalizeForRun(
      (row.title || '') + ' ' + (row.subtitle || '') + ' ' + (row.parallel_title || '')
    );
    var people = normalizeForRun((row.authors || '') + ' ' + (row.publisher || ''));

    var titleRun = longestSharedRun(read, title);
    var peopleRun = longestSharedRun(read, people);

    // The title carries the weight. An author or publisher match is
    // corroboration — a spine shows both, so a hit there is real evidence,
    // but on its own it narrows the catalogue to a publisher's whole list.
    var score = titleRun + Math.min(peopleRun, 4) * 0.5;

    row._run = titleRun;
    row._peopleRun = peopleRun;
    row._confidence = titleRun >= 4 ? 'high' : titleRun >= 3 ? 'medium' : 'low';
    row._score = score;
    row._order = index;
    return row;
  });

  scored.sort(function (a, b) {
    // Ties broken by the index's own relevance, not by title or id: it has
    // already weighed term rarity, which nothing here knows about.
    return b._score - a._score || a._order - b._order;
  });
  return scored;
}

/* ---------------- a book read by the vision model ---------------- */

/**
 * The query for a book whose title and author were read whole.
 *
 * The author goes in too: a two-character title is one bigram, shared by
 * hundreds of records, and the author is what brings the right one up.
 */
function bookExpression(read) {
  var title = String(read.title || '');
  // Titles get the first call on the clause budget, authors what is left.
  var parts = [scanExpression(title, { maxClauses: 8 }), scanExpression(read.author || '', { maxClauses: 4 })];
  return parts.filter(Boolean).join(' OR ');
}

/**
 * Which record is the book that was read, and whether that is certain.
 *
 * rankCandidates above is for a strip read badly, where any run in common is
 * news. Here the text is mostly right, so what matters is the opposite: not
 * taking 活著的意義 for 活著, or one edition for another. `sure` means a
 * reader can be sent straight to the book; anything else is shown as a
 * choice.
 *
 * @param rows candidate records, as the API or the browser names the columns
 * @param read { title, subtitle, author, publisher, volume }
 * @returns {{ sure: boolean, rows: object[] }} the likely ones, best first
 */
function matchBook(rows, read) {
  var wanted = [fold(read.title), fold((read.title || '') + (read.subtitle || ''))];
  var author = fold(read.author);
  var publisher = publisherName(read.publisher);
  var volume = volumeOf(read.volume);
  if (!wanted[0]) return { sure: false, rows: [] };

  var byBook = {};
  var scored = [];
  (rows || []).forEach(function (row, order) {
    var titles = [
      fold(row.title), fold((row.title || '') + (row.subtitle || '')),
      fold(row.parallel_title || row.parallelTitle),
    ];
    var alike = 0;
    wanted.forEach(function (w) {
      titles.forEach(function (t) { alike = Math.max(alike, likeness(w, t)); });
    });
    if (volume) {
      // The volume may be part of the title in the catalogue: 射鵰英雄傳（二）.
      titles.forEach(function (t) { alike = Math.max(alike, likeness(wanted[0] + volume, t)); });
    }
    if (alike < 0.5) return;

    var theirAuthors = fold([].concat(row.authors || []).join(' '));
    var theirPublisher = publisherName(row.publisher);
    var wrote = !!author && !!theirAuthors && sharesName(author, theirAuthors);
    var published = !!publisher && !!theirPublisher && sharesName(publisher, theirPublisher);
    // A title only partly alike, by somebody else, is another book.
    if (alike < 0.85 && author && theirAuthors && !wrote) return;
    var inVolume = !volume || titles.some(function (t) { return volumeIn(t, wanted[0]) === volume; });

    var hit = {
      row: row,
      order: order,
      alike: alike,
      wrote: wrote,
      published: published,
      contradicted: !!author && !!theirAuthors && !wrote,
      inVolume: inVolume,
      score: alike + (wrote ? 0.3 : 0) + (published ? 0.15 : 0) + (volume && inVolume ? 0.2 : 0),
    };
    // Several sources catalogue the same book; the reader sees it once.
    var key = row.path || row.isbn || row.id;
    if (byBook[key]) {
      if (byBook[key].score < hit.score) Object.assign(byBook[key], hit, { order: byBook[key].order });
      return;
    }
    byBook[key] = hit;
    scored.push(hit);
  });

  scored.sort(function (a, b) { return b.score - a.score || a.order - b.order; });
  // With the title itself found, those merely like it are noise.
  if (scored.some(function (hit) { return hit.alike >= 0.85; })) {
    scored = scored.filter(function (hit) { return hit.alike >= 0.7; });
  }
  var best = scored[0];
  var next = scored[1];
  var sure = !!best && best.alike >= 0.85 && !best.contradicted && best.inVolume &&
    (wanted[0].length >= 5 || best.wrote || best.published) &&
    (!next || best.score - next.score >= 0.1);
  return { sure: sure, rows: scored.slice(0, 8).map(function (hit) { return hit.row; }) };
}

/* Characters a cover and a catalogue often write differently. Folded only to
   compare: the index is searched for what was read. */
var VARIANTS = {
  '台': '臺', '着': '著', '裡': '裏', '峰': '峯', '群': '羣', '衛': '衞', '說': '説', '為': '爲',
  '床': '牀', '線': '綫', '痴': '癡', '秘': '祕', '啟': '啓', '真': '眞', '強': '强', '麵': '麪',
};

function fold(text) {
  return normalizeForRun(text).replace(/[^a-z0-9]/g, function (ch) { return VARIANTS[ch] || ch; });
}

/** 1 for the same text, less for each character only one of them has. */
function likeness(a, b) {
  if (!a || !b) return 0;
  return (2 * longestSharedRun(a, b)) / (a.length + b.length);
}

function sharesName(a, b) {
  var run = longestSharedRun(a, b);
  var shorter = Math.min(a.length, b.length);
  return run >= Math.min(shorter, /[a-z]/.test(a) ? 5 : 2);
}

/** A publisher without the words they all share: 三聯書店（香港）有限公司 is 三聯. */
function publisherName(text) {
  return fold(String(text || '').replace(
    /出版社|出版|有限公司|股份|公司|集團|文化|事業|圖書|書店|書局|香港|臺灣|台灣|press|publishing|publishers?|books?|limited|ltd/gi, ' '));
}

var CHINESE_NUMBERS = '零一二三四五六七八九十';

/** 第二冊, 二, Vol. 2 and 2 are one volume; so are 上 and 上冊. */
function volumeOf(text) {
  var s = String(text || '').toLowerCase().replace(/vol(ume)?|第|冊|册|卷|集|部|輯|[\s.（）()]/g, '');
  var tens = /^([二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(s);
  if (tens) return String((tens[1] ? CHINESE_NUMBERS.indexOf(tens[1]) : 1) * 10 + (tens[2] ? CHINESE_NUMBERS.indexOf(tens[2]) : 0));
  if (s.length === 1 && CHINESE_NUMBERS.indexOf(s) > 0) return String(CHINESE_NUMBERS.indexOf(s));
  return /^\d+$/.test(s) ? String(Number(s)) : s;
}

/** The volume in a catalogue title: what follows the title proper. */
function volumeIn(title, name) {
  var at = title.indexOf(name);
  return at === -1 ? '' : volumeOf(title.slice(at + name.length));
}

/* ---------------- the pieces ---------------- */

/**
 * Splits text into runs of CJK and runs of Latin/digits, dropping
 * everything else.
 *
 * Deliberately the same rule the index was built with — see tokenize.js,
 * which owns it. The two must agree or a query finds nothing, so the test
 * asserts every token produced here is one `indexTokens` would have
 * produced.
 */
function segmentsOf(text) {
  var str = String(text || '').toLowerCase();
  var out = [];
  var current = null;
  for (var i = 0; i < str.length; i++) {
    var ch = str.charAt(i);
    var cjk = isCjkChar(ch);
    var latin = /[a-z0-9]/.test(ch);
    if (!cjk && !latin) {
      current = null;
      continue;
    }
    if (!current || current.cjk !== cjk) {
      current = { cjk: cjk, text: '' };
      out.push(current);
    }
    current.text += ch;
  }
  return out.filter(function (seg) { return seg.text.length > 0; });
}

var SCAN_CJK = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/;

function isCjkChar(ch) {
  return SCAN_CJK.test(ch);
}

function bigrams(run) {
  var out = [];
  if (run.length === 1) return [];
  for (var i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  return out;
}

/** Everything that is not a letter, digit or CJK character removed. */
function normalizeForRun(text) {
  var str = String(text || '').toLowerCase();
  var out = '';
  for (var i = 0; i < str.length; i++) {
    var ch = str.charAt(i);
    if (isCjkChar(ch) || /[a-z0-9]/.test(ch)) out += ch;
  }
  return out;
}

/**
 * Length of the longest substring the two share.
 *
 * Rolling one row of the usual table, because both strings are short — a
 * strip's worth of OCR against one title — and allocating a full matrix per
 * candidate, sixty candidates a strip, is how this would become the slow
 * part of a feature whose point is speed.
 */
function longestSharedRun(a, b) {
  if (!a || !b) return 0;
  var n = b.length;
  var previous = new Uint16Array(n + 1);
  var row = new Uint16Array(n + 1);
  var best = 0;

  for (var i = 1; i <= a.length; i++) {
    var ai = a.charAt(i - 1);
    for (var j = 1; j <= n; j++) {
      if (ai === b.charAt(j - 1)) {
        row[j] = previous[j - 1] + 1;
        if (row[j] > best) best = row[j];
      } else {
        row[j] = 0;
      }
    }
    var swap = previous;
    previous = row;
    row = swap;
  }
  return best;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    scanTokens: scanTokens,
    scanQueries: scanQueries,
    scanExpression: scanExpression,
    rankCandidates: rankCandidates,
    bookExpression: bookExpression,
    matchBook: matchBook,
    longestSharedRun: longestSharedRun,
    normalizeForRun: normalizeForRun,
  };
}

if (typeof window !== 'undefined') {
  window.scanTokens = scanTokens;
  window.scanQueries = scanQueries;
  window.scanExpression = scanExpression;
  window.rankCandidates = rankCandidates;
  window.bookExpression = bookExpression;
  window.matchBook = matchBook;
  window.normalizeForRun = normalizeForRun;
}
