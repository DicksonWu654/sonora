(function (root) {
  function cleanText(text) {
    const normalized = String(text).toWellFormed().normalize('NFKC');
    if (/^[\x20-\x7e\n]*$/.test(normalized) && normalized.trim() === normalized && !/ {2,}| \n|\n |\n{3,}/.test(normalized)) return normalized;
    return normalized
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
      .replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function chunksFor(text, limit = 1200) {
    if (!Number.isInteger(limit) || limit < 32) throw new Error('Invalid passage limit.');
    let rest = cleanText(text);
    const pieces = [];
    while (rest.length > limit) {
      const window = rest.slice(0, limit + 1);
      let cut = 0;
      for (const match of window.matchAll(/\n\n|[.!?…]["'”’)]*\s+/g)) {
        const end = match.index + match[0].length;
        if (end <= limit && end >= limit * .4) cut = end;
      }
      if (!cut) {
        for (const match of window.matchAll(/\s+/g)) {
          if (match.index > 0 && match.index <= limit) cut = match.index;
        }
      }
      if (!cut) cut = limit;
      if (/[\ud800-\udbff]/.test(rest[cut - 1])) cut--;
      const piece = rest.slice(0, cut).trim();
      if (piece) pieces.push(piece);
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
    return pieces;
  }
  const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });
  const PROSE_LIMIT = 4000;
  function wordPart(text, limit, wordLimit = Infinity) {
    let cut = 0, count = 0;
    for (const word of text.slice(0, limit + 1).matchAll(/\S+/gu)) {
      const end = word.index + word[0].length;
      if (end > limit) break;
      cut = end;
      if (++count === wordLimit) break;
    }
    if (!cut) cut = limit - Number(/[\ud800-\udbff]/u.test(text[limit - 1]));
    return text.slice(0, cut);
  }
  function prosePart(text, opening = false, limit = PROSE_LIMIT) {
    const head = text.slice(0, limit + 1);
    const target = Math.min(600, limit);
    let sentence = 0;
    for (const { segment, index } of sentences.segment(head)) {
      const end = index + segment.trimEnd().length;
      if (end > limit || end === head.length && head.length < text.length) break;
      if (index + segment.length === head.length && !/[.!?…]["'”’)\]]*$/u.test(segment.trimEnd())) break;
      if (sentence && end > target) return head.slice(0, sentence);
      if (opening || end >= target) {
        if (end <= 1000) return head.slice(0, end);
        sentence = end;
        break;
      }
      sentence = end;
    }
    if (sentence && sentence <= target) return head.slice(0, sentence);
    const bound = Math.min(sentence || limit, limit);
    let clause = 0;
    for (const match of head.slice(0, bound + 1).matchAll(/(?:[;:—]|,(?=\s+(?:and|but|or|nor|so|yet|for|because|which|while|although|when|whereas)\b))["'”’)\]]*(?=\s)/giu)) {
      const end = match.index + match[0].length;
      if (end > bound) break;
      if (end >= 160) {
        if (clause >= 320 && end > 750) break;
        clause = end;
      }
    }
    if (clause) return head.slice(0, clause);
    if (sentence) return head.slice(0, sentence);
    if (opening) return wordPart(text, Math.min(240, limit), 25);
    if (text.length <= target) return text;
    return wordPart(text, target);
  }
  function openingChunksFor(text, limit = 1200) {
    if (!Number.isInteger(limit) || limit < 32) throw new Error('Invalid passage limit.');
    const normalized = cleanText(text);
    if (!normalized) return [];
    const opening = prosePart(normalized, true, limit);
    return [opening, ...chunksFor(normalized.slice(opening.length), limit)];
  }
  const api = { cleanText, chunksFor, openingChunksFor, prosePart, PROSE_LIMIT };
  if (typeof module !== 'undefined') module.exports = api;
  else root.BookText = api;
})(globalThis);
