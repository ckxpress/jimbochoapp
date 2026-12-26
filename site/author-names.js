/* The people in a book's author field, and the name each one's page is under.
 *
 * The catalogue keeps them as one line, joined with ", ", which commas inside
 * a name break up: "Beethoven, Ludwig van, 1770-1827, composer." is one person
 * and "ABC Co., Ltd." one company. split() gives one text per author, as the
 * source wrote it, for showing; nameOf() takes from such a text what is not
 * the name: 編寫, 等, "illustrated by", dates.
 *
 * Only what is certain from the text alone. 王文華文 is 王文華 with 文 for
 * 文字, but only the rest of the catalogue can tell that from a name that ends
 * in 文: see tools/authors/names.js.
 *
 * Shared by the app, the Worker and tools/d1/authors.js.
 * Test: npm run test:authors
 */
var AuthorNames = (function () {
  'use strict';

  var CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
  var LATIN = /^[\u0000-\u024f\u1e00-\u1eff\u2010-\u2019]+$/;

  var DATES = '(?:approximately |active |born |ca?\\. ?|約 ?)?\\d{3,4}\\??(?: ?[-\u2013] ?(?:\\d{3,4}\\??)?|(?= *$))';
  var ONLY_DATES = new RegExp('^' + DATES + '[).]*$');
  var END_DATES = new RegExp('[\\s,，(（]+' + DATES + '[).）]*$');

  /* What a library adds about its copy or its record. */
  var LIBRARY = /\s*(?:https?:\/\/\S*|[(（](?:purchase|gift|贈書|購入)[)）]|(?<=https?:\/\/\S+) [(（]\w*$)/gi;

  var SUFFIX = /^(?:jr|sr|inc|ltd|llc|l\.l\.c|corp|limited|incorporated|plc|gmbh|ph\.? ?d|m\.? ?d|esq|ii|iii|iv)\.?$/i;

  /* Roles in English and the Spanish that some school readers use. */
  var DOER = '(?:co-?)?(?:author|editor|writer|translator|illustrator|photographer|compiler|contributor|narrator|composer|artist|' +
    'director|performer|producer|arranger|lyricist|annotator|designer|conductor|instrumentalist|singer|actor|screenwriter|publisher|autor|interviewer|interviewee|adapter|creator|reviewer|consultant)s?(?:-in-chief)?';
  var DONE = '(?:(?:re)?written|(?:re)?edited|illustrated|translated|adapted|compiled|revised|retold|told|recorded|directed|produced|' +
    'created|designed|photographed|arranged|arrangement|composed|developed|prepared|presented|selected|introduced|introduction|foreword|' +
    'reediting|story|text|texts|words|music|lyrics|pictures|illustrations?|photographs?|photos|drawings?|paintings?|art|artwork|' +
    'escrito|reescrito|ilustrado|adaptado|desarrollado|editorialmente|editado|traducido)';
  var AND = '(?:\\s*(?:,|&|/|\\band\\b|\\by\\b|\\be\\b)\\s*|\\s+)';
  var ROLES = '(?:' + DOER + '|' + DONE + '|general|chief|by|por|et al|etc)';
  var ONLY_ROLES = new RegExp('^[\\[(]*(?:(?:and|with|y|e)\\s+)?' + ROLES + '(?:' + AND + ROLES + ')*[\\]).:\\s]*$', 'i');
  var BY = new RegExp('^\\[?(?:(?:and|with|y|e)\\s+)?(?:original\\s+|historia original de\\s+)?(?:' + DONE + '(?:' + AND + DONE + ')*\\]?\\s+)?(?:by|por)\\s+', 'i');
  // In small letters only: "Artist House" is a name.
  var DOER_FIRST = new RegExp('^\\[?(?:and\\s+)?' + DOER + '(?:/' + DOER + ')*\\.?:?\\s+(?=[^a-z])');
  var DOER_LAST = new RegExp('[\\s,]+[\\[(]?' + DOER + '[\\])]?\\.?$');

  /* Roles in Chinese. The importers take one from the end of a name; these are
     the ones they leave. Those of one character are only certain when there
     are several: 作.插圖. */
  var LONG = '(?:文字作者|藝術創作者|歌詞作者|(?:插[圖畫]|繪圖|攝影|口述|翻譯|編輯|編著|設計|演講|作曲|作詞|演唱|樂器演奏|演奏|研究|受訪|訪問|主辦|' +
    '評論|監修|審查|製圖|編舞|表演|改編|朗讀|作|編|著|譯|繪)者|翻|朗讀|作畫|漫畫|編校|點校|編劇|撰稿|' +
    '(?:總|共同|聯合|故事|採訪|編輯|樂譜|漫畫|插畫|譯注及)?(?:編著|編寫|編撰|編纂|編製|編審|編選|撰文|撰寫|執筆|監修|主講|講述|口述|策劃|主筆|文字|插圖|插畫|繪製|譯製|' +
    '攝影|審訂|審定|改編|改寫|導讀|整理|校對|作曲|編曲|作詞|原著|原作|主編|總編輯|合著))';
  var ANY = '(?:' + LONG + '|譯[註注]|選譯|編譯|主校|解說|原|著|作|編|譯|繪|撰|註|注|文|圖|輯|選|攝|講)';
  var DOT = '\\s*[.．·‧・、/／&＆兼]\\s*';
  var END_LONG = new RegExp('\\s*[\\[(（]?(?:' + ANY + DOT + ')*(?:' + LONG + '|' + ANY + '(?=' + DOT + '?$)(?:' + DOT + ')|' + ANY + DOT + ANY + ')[\\])）]?\\s*[.．]?$');
  // One role is certain too when a space or a bracket parts it from the name.
  var ROLE_APART = /(?:\s+|(?<=[)）]))(?:著|編|譯|校|校注|評注)$/;
  var END_BRACKETED = /\s*[[〔【](?:作|著|編|譯|繪|撰|文|圖|編著|主編)[\]〕】]$/;
  var ONLY_LONG = new RegExp('^(?:(?:' + ANY + '|編輯|導演|編劇|歌詞|故事)(?:' + DOT + '|\\s+|$))+$');

  /* Words left where a comma parted a description: "managing, editor". */
  var LEFTOVER = /^(?:the|others?|editorial|contributing|legal|managing|publishing|advisory|associate|assistant|executive|senior|special|critical|active|study|notes?|editing|translation|photography|publishing manager|issuing body|host institution|special editorial|editorial board|exegetical notes|copious indexes)$/;
  // "author. https://…", cut short where the source ran out of room.
  var CUT = new RegExp('^(?:' + DATES + ' *)?' + DOER + '\\.? +(?:\\(\\S*|h|ht|htt|https?:?|aut\\S*)$');

  /* 等, after which the source names no one. One author's name ends in it. */
  var OTHERS = /\s*(?:等(?:人|著|編|編著|合著)?|(?:\.\.\.\s*)?[\[(]?\bet al\b\.?[\])]?\.?(?:\s*\(eds?\.\))?\.?)$/;
  var REAL = /^親野智可等/;

  // The dynasty or country a cataloguer puts first.
  var ORIGIN = /^[(（〔[【](?:先秦|西漢|東漢|三國|魏|蜀|吳|西晉|東晉|晉|南朝.?|北朝.?|北魏|北齊|梁|隋|唐|五代|北宋|南宋|宋|遼|金|元|明|清|民國|漢|戰國|春秋|秦|日|美|英|法|德|俄|韓|加|意)[)）〕\]】]\s*/;

  /* Left of a name whose other half is missing: a dynasty, a surname, or a
     role. Other names of one character are pen names. */
  var NOT_ALONE = '清明宋唐元漢晉隋魏梁齊周秦金遼製陳林王張李劉楊黃蔡吳徐鄭謝郭洪曾邱廖賴葉蘇莊呂江何蕭羅高潘簡朱鍾游彭詹胡施沈余盧顏趙許方孫馬鄧馮蔣任樊雷湯';

  var NOBODY = /^(?:佚名|不詳|不详|未詳|未详|匿名|作者不詳|作者不详|無作者|無|无|多人|眾人|群著|集體創作|(?:various|varios|multiple|many|several|unknown|anon|anonymous|anonyme|anónimo|no|none)(?: (?:authors?|artists?|writers?|contributors?|autores|editors?))?|n a|na|tba|tbc|authors?|staff|editorial staff|not available|not identified|ai|hong kong|taiwan|china|singapore|macau)$/;

  var ORG = /\b(?:co|company|companies|limited|ltd|inc|corp|corporation|group|holdings?|association|authority|department|dept|office|committee|council|society|institute|university|college|school|press|publish\w*|books|studios?|club|bank|centre|center|foundation|union|trust|services?|international|global|national|ministry|bureau|museum|library|church|team|partners|design|games|media|entertainment|technolog\w*|sciences?|research|education|conference|workshop|symposium|development|staff|editors|board)\b/i;

  function depth(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      if (s[i] === '(' || s[i] === '（') n++;
      else if (s[i] === ')' || s[i] === '）') n--;
    }
    return n;
  }

  var bare = function (s) { return s.replace(LIBRARY, '').trim(); };
  var isDates = function (s) { return ONLY_DATES.test(s); };
  var words = function (s) { return s.split(/\s+/).length; };
  /* Half of "Surname, Given". */
  var half = function (s, most) {
    return LATIN.test(s) && /^[^a-z]|^(?:van|von|de|du|la|le|al)\b/.test(s) && /[a-z]/i.test(s) && !/\d/.test(s) && words(s) <= most && !ORG.test(s) && !SUFFIX.test(s) && !ONLY_ROLES.test(s);
  };

  /** One text per author, as written. */
  function split(line) {
    var parts = String(line || '').split(/, /);
    var i;
    // Whole again: brackets that hold a comma.
    var whole = [];
    for (i = 0; i < parts.length; i++) {
      var end = i;
      for (var open = depth(parts[i]); open > 0 && end + 1 < parts.length && end - i < 6;) open += depth(parts[++end]);
      if (end > i && open === 0) {
        whole.push(parts.slice(i, end + 1).join(', '));
        i = end;
      } else whole.push(parts[i]);
    }
    var out = [];
    whole.forEach(function (raw) {
      var part = raw.trim();
      if (!part) return;
      var text = bare(part);
      var last = out.length - 1;
      if (last >= 0 && SUFFIX.test(text)) {
        out[last] += ', ' + part;
        return;
      }
      var role = (/\.$/.test(text) || /https?:/.test(part)) && ONLY_ROLES.test(text);
      var noted = isDates(text.replace(DOER_LAST, '').replace(END_LONG, ''));
      if (last >= 0 && (role || noted) && !/, /.test(out[last])) {
        // "Surname, Given, 1900-1980" and "Surname, Given, author."
        if (last >= 1 && half(bare(out[last - 1]), noted ? 3 : 1) && half(bare(out[last]).replace(/\s*\(.*\)$/, ''), 4) && !/, /.test(out[last - 1])) {
          out.splice(last - 1, 2, out[last - 1] + ', ' + out[last] + ', ' + part);
          return;
        }
        if (noted) out[last] += ', ' + part;
        else if (text) out.push(part);
        return;
      }
      if (last >= 0 && (role || !text) && /, /.test(out[last])) {
        out[last] += ', ' + part;
        return;
      }
      several(part).forEach(function (p) { out.push(p); });
    });
    return out;
  }

  /** Names a source joined some other way. */
  function several(part) {
    // "魯直 著，魯曉鵬 編" and "原哲夫;Dixon". A comma or ; in brackets is the name's own.
    var joined = part.replace(/[(（][^()（）]*[)）]/g, function (m) { return m.replace(/[，;；]/g, '\u0001'); }).split(/\s*[，;；]\s*/);
    if (joined.length > 1 && CJK.test(part) && joined.every(function (p) {
      var name = p.replace(/[(（][^()（）]*[)）]/g, '').replace(OTHERS, '').replace(ROLE_APART, '').replace(END_LONG, '').trim();
      return ROLE_APART.test(p) || (name.length >= 2 && name.length <= (!CJK.test(name) ? 12 : /，/.test(part) ? 4 : 5) && !/[《》()（）]/.test(name));
    })) return joined.map(function (p) { return p.replace(/\u0001/g, '，'); });
    var both = /^(.+[\s)）]著) (\S+ 譯)$/.exec(part);
    if (both) return [both[1], both[2]];
    var list = part.split(/\s*[、，,]\s*/);
    if (list.length > 1 && list.every(function (p) { return CJK.test(p) && p.length >= 2 && p.length <= 4 && !/[《》()（）]/.test(p); })) return list;
    var two = /^([^和與及]{3})[和與及]([^和與及]{3}等)$/.exec(part);
    if (two) return [two[1], two[2]];
    two = /^(.+?) (?:and|&) (.+)$/.exec(part);
    if (two && !/ (?:and|&) /.test(two[2]) && [two[1], two[2]].every(function (p) {
      p = p.replace(BY, '').replace(/\.$/, '');
      return LATIN.test(p) && words(p) >= 2 && words(p) <= 3 && !ORG.test(p) && !/[\d()\[\]:]/.test(p) &&
        p.split(' ').every(function (w) { return /^[A-Z\u00c0-\u00de]/.test(w); });
    })) return [two[1], two[2]];
    return [part];
  }

  /** The name in one of those texts, or '' where there is none. */
  function nameOf(text) {
    var s = bare(String(text || '').replace(/\s+/g, ' '));
    if (ONLY_ROLES.test(s) || ONLY_LONG.test(s) || LEFTOVER.test(s) || CUT.test(s) || isDates(s)) return '';

    // "Beethoven, Ludwig van, 1770-1827, composer." the other way round.
    var parts = depth(s) === 0 ? s.replace(/\([^()]*\)/g, function (m) { return m.replace(/, /g, '\u0001'); }).split(', ') : [s];
    parts = parts.map(function (p) { return p.replace(/\u0001/g, ', '); });
    var kept = parts.filter(function (p, i) {
      return i === 0 || !(isDates(p.replace(DOER_LAST, '').replace(END_LONG, '')) || ONLY_ROLES.test(p) || ONLY_LONG.test(p));
    });
    if (kept.length === 2 && kept.length < parts.length && !SUFFIX.test(kept[1])) {
      s = kept[1].replace(/\s*\([^()]*\)$/, '') + ' ' + kept[0];
    } else {
      s = kept.map(function (p, i) { return i && SUFFIX.test(p) ? ' ' + p : (i ? ', ' : '') + p; }).join('');
    }

    for (var before = null, n = 0; before !== s && n < 6; n++) {
      before = s;
      s = s.replace(BY, '').replace(DOER_FIRST, '').replace(DOER_LAST, '').replace(ORIGIN, '');
      if (CJK.test(s)) {
        // Not the end of a library's note on which 劉鳴 this is: (歷史作者).
        s = s.replace(END_LONG, function (m, at) { return depth(s.slice(0, at)) > 0 ? m : ''; }).replace(END_BRACKETED, '').replace(ROLE_APART, '');
      }
      if (!REAL.test(s)) s = s.replace(OTHERS, '');
      s = s.replace(END_DATES, '');
      // Which of its meetings a conference's papers are from.
      s = s.replace(/\s*[(（](?:\d+\w* ?: ?|民? ?\d{2,4} ?: ?)[^()（）]*[)）]?\.?$/, '');
      s = s.replace(/^\[([^\[\]]*)\]\.?$/, '$1').replace(/^\[(?=[^\]]*$)/, '');
      s = s.replace(/^[\s,，.;；:：、]+|[\s,，;；:：、/／]+$/g, '');
      // A full stop that is not part of an initial or of "Jr."
      s = s.replace(/([^\s.]{2,})\.$/, function (m, w) { return /^(?:jr|sr|inc|ltd|co|corp|st|ph\.?d|m\.d|esq)$/i.test(w) || /\.\w$/.test(w) ? m : w; });
    }
    if (depth(s) > 0 && /[(（][^)）]*$/.test(s)) s = s.replace(/\s*[(（][^)）]*$/, '');
    if (depth(s) < 0) s = s.replace(/[)）]$/, '');
    // [] is a character the source could not write: 釋德[] is many people.
    if (/\[\]|\ufffd|^\d{3,4}\??-/.test(s) || ONLY_ROLES.test(s) || ONLY_LONG.test(s) || LEFTOVER.test(s) || SUFFIX.test(s)) return '';
    var letters = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (NOBODY.test(letters)) return '';
    // What search can find (site/tokenize.js), and more than a stray letter.
    if (!CJK.test(s) && !/[a-z]/i.test(s)) return '';
    if ([...letters].length < 2 && (!CJK.test(letters) || NOT_ALONE.indexOf(letters) !== -1)) return '';
    return s;
  }

  /** The names in a whole line, each once. */
  function names(line) {
    return split(line).map(nameOf).filter(function (n, i, all) { return n && all.indexOf(n) === i; });
  }

  return { split: split, nameOf: nameOf, names: names, CJK: CJK };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = AuthorNames;
if (typeof window !== 'undefined') window.AuthorNames = AuthorNames;
