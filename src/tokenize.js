const STOPWORDS = new Set([
  // English function words.
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here',
  'him', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my',
  'no', 'not', 'of', 'on', 'or', 'our', 'she', 'should', 'so', 'some', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'why', 'will', 'with', 'would', 'you', 'your',
  // Common Chinese function characters/words.
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '我们', '你们', '他们',
  '这', '那', '和', '与', '及', '就', '都', '也', '很', '吗', '呢', '吧', '啊',
  '呀', '把', '被', '给', '为', '对', '让', '请', '一个', '一些', '什么', '怎么',
  '如何', '可以', '能', '会', '要', '有', '个', '上', '下', '中', '里',
]);

const WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const HAN_RUN = /\p{Script=Han}+/gu;
const WORD = /[\p{L}\p{N}_]+/gu;
const COMPOUND = /[\p{L}\p{N}_]+(?:[.\-:/][\p{L}\p{N}_]+)+/gu;

function addToken(tokens, token) {
  if (!token || token.length > 200 || STOPWORDS.has(token)) return;
  tokens.add(token);
}

/**
 * Tokenize mixed Chinese/English text for a SQLite FTS5 unicode61 index.
 * Chinese text gets its words plus character unigrams and bigrams so partial
 * matches work without a Chinese dictionary; ASCII/code text keeps whole
 * dotted/hyphenated/slashed identifiers alongside their parts.
 */
export function tokenize(text) {
  if (text === undefined || text === null) return [];
  const normalized = String(text).normalize('NFKC').toLowerCase();
  const tokens = new Set();

  for (const match of normalized.matchAll(HAN_RUN)) {
    const run = match[0];
    for (let index = 0; index < run.length; index += 1) {
      addToken(tokens, run[index]);
      if (index + 1 < run.length) addToken(tokens, run.slice(index, index + 2));
    }
    for (const segment of WORD_SEGMENTER.segment(run)) {
      if (segment.isWordLike) addToken(tokens, segment.segment);
    }
  }

  const withoutHan = normalized.replace(HAN_RUN, ' ');
  for (const match of withoutHan.matchAll(COMPOUND)) addToken(tokens, match[0]);
  for (const match of withoutHan.matchAll(WORD)) addToken(tokens, match[0]);

  return [...tokens];
}

export function tokenizeText(text) {
  return tokenize(text).join(' ');
}
