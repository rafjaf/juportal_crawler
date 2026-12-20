import { basisArticles } from './basis.js';
import { extractLegalBasisKey } from './utils.js';

// Justel dossier 1994-02-17/30 took effect ten days after publication.
// Do not translate article numbers between the two versions.
export function applicableConstitution(eli, date) {
  const match = eli.match(/(?:\/|[?&](?:cn|numac|numac_search)=)(1831020701|1994021048|1994021730)(?:\/|&|$)/);
  if (!match) return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  return (match[1] === '1831020701') === (date < '1994-02-27');
}

const justel = 'https://www.ejustice.just.fgov.be/eli/';
const constitution = {
  1831: justel + 'constitution/1831/02/07/1831020701/justel',
  1994: justel + 'constitution/1994/02/17/1994021048/justel',
};

// Match the source row itself, never a date, an unrelated translation or
// a shared sitemap URL alone. See docs/crawler-review.md for the sources.
export function verifiedBasis(key, element) {
  const { date, article, legalBasisFR, legalBasisNL, abstractFR, abstractNL } = element;
  const raw = [legalBasisFR, legalBasisNL].find(t => t && extractLegalBasisKey(t) === key);
  if (!raw) return null;

  const version = key.match(/^(?:Constitution|Grondwet) (1831|1994) - (\d+)(bis)?(?:,L\d+)?$/i);
  if (version) {
    const eli = constitution[version[1]];
    const number = Number(version[2]);
    const art = version[2] + (version[3] || '').toLowerCase();
    if (!applicableConstitution(eli, date) || art !== article?.toLowerCase()) return null;
    if (!number || number > (version[1] === '1831' ? 139 : 198)) return null;
    // A legacy motivation reference can be labelled "1994 - 97" even
    // though that number in the coordinated text concerns ministers.
    if (version[1] === '1994' && art === '97' && !/ministre|minister/i.test([abstractFR, abstractNL].join(' '))) return null;
    return { eli, article: art };
  }

  const procedure = key.match(/^(?:Code d'instruction criminelle|Wetboek van Strafvordering) - (40[7-9]|41[0-6])(?:,L?\d+(?:\(oud\))?)?$/i);
  if (procedure && article === procedure[1]) {
    return { eli: justel + 'loi/1808/12/10/1808121050/justel', article };
  }

  const context = [abstractFR, abstractNL].join(' ');
  const parsed = basisArticles(raw, false).map(a => a.toLowerCase());
  let art = article?.toLowerCase();
  // Some older crawls kept the publication counter or "general".
  if (parsed.length === 1 && (art === 'general' || (art === '01' && / - 01$/.test(raw)))) {
    art = parsed[0];
  }
  if (!parsed.includes(art) || !/^[1-9]\d*(?:bis|ter|quater|quinquies|sexies)?$/.test(art)) return null;
  const number = parseInt(art, 10);
  let eli;
  if (/^(Code de Commerce|Wetboek van Koophandel) - 18-04-1851$/i.test(key) && number >= 437 && number <= 614) {
    eli = justel + 'loi/1851/04/18/1851041850/justel';
  } else if (/^(Code de Commerce|Wetboek van Koophandel) - 30-11-1935$/i.test(key) && number <= 219) {
    eli = justel + (number < 165 ? 'loi/1935/11/30/1935113051/justel' : 'loi/1935/11/30/1935113052/justel');
  } else if (/^(Lois coordonnées|Gecoordineerde Wetten) - 18-07-1977$/i.test(key)) {
    if (!/douan|accijn|accise/i.test(context)) return null;
    eli = justel + 'loi/1977/07/18/1977071850/justel';
  } else if (/^(Loi|Wet) - 17-02-1994$/i.test(key) && number <= 198) {
    if (!applicableConstitution(constitution[1994], date) || !/\b(?:constitution|grondwet)\b/i.test(context)) return null;
    // A generic title needs an explicit reference to this article as well.
    const citation = new RegExp('\\b' + art + '\\b(?: et \\d+)?(?:, alinéa \\d+,)? (?:de la Constitution|(?:van de )?Grondwet)\\b', 'i');
    if (!citation.test(context)) return null;
    eli = constitution[1994];
  } else if (/^(Code pénal|Strafwetboek) - 08-06-1867$/i.test(key)) {
    eli = justel + 'loi/1867/06/08/1867060850/justel';
  } else if (/^(Code des impôts sur les revenus|Wetboek van Inkomstenbelastingen) - 26-02-1964$/i.test(key)) {
    eli = justel + 'loi/1964/02/26/1964022650/justel';
  } else if (/^(Lois coordonnées|Gecoordineerde Wetten) - 30-04-1962$/i.test(key)) {
    // The title "coordinated laws" alone is too generic.
    if (!/milic|militi|militair|dienstplicht/i.test(context)) return null;
    eli = justel + 'loi/1962/04/30/1962043050/justel';
  } else {
    return null;
  }

  return { eli, article: art };
}
