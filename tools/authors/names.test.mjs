// Who a book's authors are, and which names are one. Run: npm run test:authors
import names from './names.js';
import AuthorNames from '../../site/author-names.js';

let failures = 0;
function check(name, ok, got) {
  if (!ok) failures++;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : '\n       got ' + JSON.stringify(got)));
}
/** The names in each line are those given, separated by " | ". */
function reads(what, lines) {
  const wrong = Object.entries(lines).filter(([line, want]) => AuthorNames.names(line).join(' | ') !== want);
  check(what, !wrong.length, wrong.map(([line]) => [line, AuthorNames.names(line)]));
}

reads('several authors', {
  '高田裕三, 朱目彤': '高田裕三 | 朱目彤',
  '于木魚，周冰冰，陶辭': '于木魚 | 周冰冰 | 陶辭',
  'Kwok-kan Tam & Wimal Dissanayake.': 'Kwok-kan Tam | Wimal Dissanayake',
  '朗天, 廖偉棠和鄧小樺等': '朗天 | 廖偉棠 | 鄧小樺',
  '三毛, 三毛著.': '三毛',
  '巴刻（J. I. Packer） 著，黃文祐 譯': '巴刻（J. I. Packer） | 黃文祐',
  '法蘭西斯．達爾文（Francis Darwin）著 秦浚哲 譯': '法蘭西斯．達爾文（Francis Darwin） | 秦浚哲',
  '莊陳有口述，江瓊珠撰文': '莊陳有 | 江瓊珠',
  '吳載昶，王金峰編著': '吳載昶 | 王金峰',
  '武論尊, 原哲夫;Dixon': '武論尊 | 原哲夫 | Dixon',
  '編輯心裡苦，但編輯不說': '編輯心裡苦，但編輯不說',
});
reads('one name with commas or "and" in it', {
  'Zylox-Tonbridge Medical Technology Co., Ltd.': 'Zylox-Tonbridge Medical Technology Co. Ltd.',
  'Robert Downey, Jr., Jane Doe': 'Robert Downey Jr. | Jane Doe',
  '彭正雄, Breakazine 創作小組 (彼, 桀, onki, gi)': '彭正雄 | Breakazine 創作小組 (彼, 桀, onki, gi)',
  'Hong Kong Examinations and Assessment Authority': 'Hong Kong Examinations and Assessment Authority',
  '教育局課程發展處個人、社會及人文教育組': '教育局課程發展處個人、社會及人文教育組',
  'Beethoven, Ludwig van, 1770-1827, composer. https://id.oclc.org/worldcat/entity/x': 'Ludwig van Beethoven',
  'Buck, Pearl S. (Pearl Sydenstricker), 1892-1973, author. (Purchase)': 'Pearl S. Buck',
  'Tang, Yijie, author.': 'Yijie Tang',
  '三毛, 1943-1991': '三毛',
  'ICCSA (Conference) (24th : 2024 : Hanoi, Vietnam)': 'ICCSA (Conference)',
});
reads('without 等 and roles', {
  'dmstfctn 等': 'dmstfctn', '林紀東等編纂': '林紀東', 'Minglu Li ... [et al.] (eds.).': 'Minglu Li',
  '許添盛主講': '許添盛', '何宜叡翻': '何宜叡', '池上遼一漫畫': '池上遼一', 'Lucy Cousins作.插圖': 'Lucy Cousins', '蔡明耀[作]': '蔡明耀', '(清)袁枚': '袁枚',
  'author Yang Yi Fei': 'Yang Yi Fei', 'adapted and written by Thomas W. Braam': 'Thomas W. Braam',
  'escrito por Bridget Krone, adaptado, reescrito por DoSue EduTech Corp.': 'Bridget Krone | DoSue EduTech Corp.',
});
reads('names that only look as if they had one', {
  親野智可等: '親野智可等', 陳平原: '陳平原', 池田大作: '池田大作', 'Artist House': 'Artist House', midori: 'midori',
  '劉鳴 (中國歷史作者)': '劉鳴 (中國歷史作者)', '張立顗 (Chang, Poy)': '張立顗 (Chang, Poy)', 加蘭2020: '加蘭2020', 困: '困',
});
reads('no one', { 佚名: '', 'Various Authors': '', '文字作者, 藝術創作者': '', '蔣勳 演講者, 演唱者': '蔣勳', '1978- author. ht': '', 'managing, editor': '', 'edited, translated': '', '曹雪芹, 清': '曹雪芹', '釋德[]': '', '1978- author. https://id.oclc.org/x (Purch': '', '': '' });
check('the text shown is as the source has it', AuthorNames.split('許添盛主講, Garrett, Randall, 1927-1987').join(' | ') === '許添盛主講 | Garrett, Randall, 1927-1987',
  AuthorNames.split('許添盛主講, Garrett, Randall, 1927-1987'));

const none = { same: [], apart: [] };
const group = (list, hand = none, held) => Object.fromEntries(names.mainNames(new Map(Object.entries(list)), held, hand));
const pages = (g) => new Set(Object.values(g)).size;

let g = group({ 'J. K. Rowling': 9, 'JK Rowling': 2, 'J.K. ROWLING': 1, 羅樂: 5, 罗乐: 1, 'Joël Dicker': 3, 'Joel Dicker': 1, '三河 ごーすと': 1, 三河ごーすと: 2 });
check('one name, written differently', pages(g) === 4 && g['J.K. ROWLING'] === 'J. K. Rowling' && g['罗乐'] === '羅樂' && g['Joel Dicker'] === 'Joël Dicker', g);
g = group({ 'Li Na': 3, Lina: 2, 'Na Li': 1, ガガ: 2, カカ: 1, 陳大為: 4, '陳大為 (法律)': 2 });
check('names that differ', pages(g) === 7, g);
g = group({ 王文華: 9, 王文華文: 20, 莊吉發: 2, 莊吉發譯: 17, 池田大作: 62, 池田大: 3, 陳平: 5, 陳平原: 13, 歐陽文文: 1 });
check('a role of one character, where the name is known without', g['王文華文'] === '王文華' && g['莊吉發譯'] === '莊吉發' && g['池田大'] === '池田大作' && g['陳平原'] === '陳平原' && g['歐陽文文'] === '歐陽文文', g);
g = group({ '彼得.杜拉克(Peter F. Drucker)': 9, '彼得·杜拉克': 2, '大衛.李(David Lee)': 2, '大衛.李(Dawei Li)': 1, '大衛.李': 1, '賴潔穎(Alvita Lai)': 2, 賴潔穎: 1 });
check('a translated name, with and without the original', g['彼得·杜拉克'] === '彼得.杜拉克(Peter F. Drucker)' && pages(g) === 6, g);
g = group({ 甲乙: 9, 甲乙丙: 2, 'A B': 5, AB: 1 }, { same: [['甲乙丙', '甲乙']], apart: [['A B', 'AB']] });
check('hand.json overrules', g['甲乙'] === '甲乙丙' && g.AB === 'AB', g);
g = group({ 羅樂: 5, 罗乐: 9 }, none, new Map([['羅樂', '羅樂'], ['罗乐', '羅樂']]));
check('the name that led before still does', g['罗乐'] === '羅樂', g);

process.exit(failures ? 1 : 0);
