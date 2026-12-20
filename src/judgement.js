import * as cheerio from 'cheerio';
import { logInfo, timestamp } from './logger.js';
import { fetchWithRetry } from './fetch.js';
import { RE_LEGAL_PRINCIPLE } from './constants.js';
import { normalizeWhitespace, extractLegalBasisKey, extractDateFromBasisText } from './utils.js';
import { basisArticles, basisLink, incompatibleVolume } from './basis.js';
import { correctEliByDate } from './split_texts.js';

/**
 * Labels used for legal bases in different languages.
 */
const LEGAL_BASES_LABELS = ['Bases légales:', 'Wettelijke bepalingen:'];

/**
 * Download the raw HTML for a judgement page.
 * Separated from parsing so callers can pre-fetch concurrently while other
 * work is still in progress.
 */
export async function fetchJudgementHtml(judgementUrl) {
  logInfo(`${timestamp()} Downloading judgement page: ${judgementUrl}`);
  return await fetchWithRetry(judgementUrl);
}

/**
 * Parse a previously downloaded judgement HTML string and return an array of
 * fiches: { abstract, legalBases: [{article, eli}], missingEliBases }.
 */
export function parseJudgementHtml(html) {
  const $ = cheerio.load(html);

  const fiches = [];
  const unextractable = [];

  // Each fieldset with "Fiche(s) N" legend groups an abstract with its legal bases
  $('fieldset').each((_, fieldset) => {
    const $fieldset = $(fieldset);
    const legend = $fieldset.find('legend').first().text().trim();
    
    // Check if this is a "Fiche" or "Fiches" fieldset
    if (!legend.startsWith('Fiche')) return;

    // Extract abstract text from the div inside the fieldset (new-format pages)
    const abstractDiv = $fieldset.children('div').first();
    const abstractText = normalizeWhitespace(abstractDiv.text());

    // Extract legal bases from "Bases légales:" / "Wettelijke bepalingen:" rows.
    // Also capture "Mots libres:" / "Vrije woorden:" as fallback abstract for
    // old-format pages that have a table structure instead of a leading div.
    const basesLegales = [];
    const missingEliBases = [];
    let motsLibresFR = null;
    let motsLibresNL = null;
    $fieldset.find('tr').each((_, tr) => {
      const $tr = $(tr);
      const $labelTd = $tr.find('td').first();
      const label = normalizeWhitespace($labelTd.text()).replace(/\s+:$/, ':');

      // Capture fallback abstract text from Mots libres / Vrije woorden rows
      if (label === 'Mots libres:') {
        motsLibresFR = normalizeWhitespace($labelTd.next('td').find('p.description-notice-table').text()) || motsLibresFR;
        return;
      }
      if (label === 'Vrije woorden:') {
        motsLibresNL = normalizeWhitespace($labelTd.next('td').find('p.description-notice-table').text()) || motsLibresNL;
        return;
      }

      // Check if this row contains legal bases (FR or NL label)
      if (!LEGAL_BASES_LABELS.includes(label)) return;
      const basisLang = label === 'Bases légales:' ? 'fr' : 'nl';

      const $descTd = $labelTd.next('td');
      if (!$descTd.length) return;

      // Find all ELI links and their associated text
      const entries = $descTd.find('p.description-notice-table').toArray()
        .flatMap(p => ($(p).html() || '').split(/<br\b[^>]*>/i));
      for (const entry of entries) {
        const $entry = cheerio.load(entry);
        const text = normalizeWhitespace($entry.root().text());
        if (!text) continue;
        const link = basisLink($entry('a[href*="/eli/"], a[href*="cgi_loi"], a[href*="cgi_wet"]').attr('href'));
        const articles = basisArticles(text, !!link);
        if (!articles.length) {
          if (RE_LEGAL_PRINCIPLE.test(text)) {
            missingEliBases.push({ article: null, rawLegalBasisText: text });
          } else {
            unextractable.push(text);
          }
          continue;
        }
        // Keep the text and date of this row, even when another act in
        // the same fiche cites the same article number.
        for (const article of articles) {
          const base = { article, [basisLang === 'fr' ? 'legalBasisFR' : 'legalBasisNL']: text };
          if (link) {
            const eli = correctEliByDate(link, article, extractDateFromBasisText(text));
            if (incompatibleVolume(eli, article)) unextractable.push(text);
            else basesLegales.push({ ...base, eli });
          } else {
            missingEliBases.push({ ...base, rawLegalBasisText: extractLegalBasisKey(text) });
          }
        }
      }
    });

    // Skip fieldsets with no useful content at all
    if (!abstractText && !motsLibresFR && !motsLibresNL && basesLegales.length === 0 && missingEliBases.length === 0) return;

    fiches.push({
      abstract: abstractText,
      language: $('html').attr('lang')?.slice(0, 2).toLowerCase(),
      motsLibresFR,
      motsLibresNL,
      legalBases: basesLegales,
      missingEliBases,
    });
  });

  return { fiches, unextractable };
}
/**
 * Convenience wrapper: fetch + parse in one call.
 * Used by targeted (single-URL) runs that don't need pre-fetching.
 */
export async function parseJudgementPage(judgementUrl) {
  const html = await fetchJudgementHtml(judgementUrl);
  return parseJudgementHtml(html); // returns { fiches, unextractable }
}