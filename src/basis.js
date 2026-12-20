import { findSplitTextByEli, articleBelongsToPart } from './split_texts.js';
import { RE_ART_REF_WITH_COUNTER, RE_ART_REF_NO_COUNTER, RE_ART_REF_NO_DATE,
  RE_OLD_STYLE_ART_REF, RE_REF_NO_ART } from './constants.js';
import { extractOldStyleArticle, extractOldStyleArticleWithEli, parseArticleNumbers,
  extractLegalBasisKey, normalizeCgiUrl, normalizeEliToFrench } from './utils.js';

export function basisLink(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (url.includes('/eli/')) return normalizeEliToFrench(url);
  return normalizeCgiUrl(url);
}

// An empty result means the reference needs review. Never interpret a
// trailing publication counter as an undated article after a failed match.
export function basisArticles(text, linked) {
  const modern = text.match(RE_ART_REF_WITH_COUNTER) ||
    text.match(RE_ART_REF_NO_COUNTER) || text.match(RE_ART_REF_NO_DATE);
  if (modern) return parseArticleNumbers(modern[1], text);
  if (/\d{2}-\d{2}-\d{4}/.test(text)) {
    const articles = extractOldStyleArticleWithEli(text) ||
      (!linked && extractOldStyleArticle(text));
    if (articles) return articles;
    return RE_REF_NO_ART.test(text) ? ['general'] : [];
  }
  const old = text.match(RE_OLD_STYLE_ART_REF);
  if (old) return parseArticleNumbers(old[1], text);
  if (/ - \d+(?:bis|ter)?,(?:L|§|\d+\$)/i.test(text)) return extractOldStyleArticle(text) || [];
  return [];
}

// Only resolve an unlinked XML reference with evidence for the same act.
// In particular, "general" or the same article number alone is insufficient.
export function matchesBasis(missing, linked) {
  if (missing.article !== linked.article || !missing.article) return false;
  return [linked.legalBasisFR, linked.legalBasisNL, linked.rawText].some(
    text => text && extractLegalBasisKey(text) === missing.rawLegalBasisText
  );
}

// A conflicting volume in a language variant must not override a sound
// reference from the other variant.
export function incompatibleVolume(eli, article) {
  const match = findSplitTextByEli(eli);
  return match?.splitText.names.fr === 'nouveau Code civil' &&
    !articleBelongsToPart(article, match.part);
}
