import * as cheerio from 'cheerio';
import { parseJudgementHtml } from './judgement.js';
import { normalizeWhitespace } from './utils.js';

const ACT = new RegExp('\\b(?:' + [
  /grondwet|constitution|WER|EVRM|CEDH/,
  /décision-cadre \d+\/\d+\/JAI/,
  /besluit van de Vlaamse regering van \d+ [\wÀ-ÿ]+ \d{4}/,
  /(?:gerechtelijk |oud |burgerlijk |straf)?wetboek(?: van [\w-]+)?/,
  /wet (?:van \d+ [\wÀ-ÿ]+ \d{4}|Bescherming Persoon Geesteszieke|Strafuitvoering|Beroepsuitoefeningsverbod)/,
  /code (?:judiciaire|pénal|civil|d['’]instruction criminelle|de [\w-]+|des [\w-]+)/,
  /(?:loi|décret) du \d+ [\wÀ-ÿ]+ \d{4}/,
  /(?:a\.?r|k\.?b)\.? (?:du |van )?\d+ [\wÀ-ÿ]+ \d{4}/,
  /convention (?:de sauvegarde des droits de l['’]homme(?: et des libertés fondamentales)?|européenne [^,;.]{1,60})/,
  /[\w-]+wet/,
].map(pattern => pattern.source).join('|') + ')\\b', 'i');

// Manual review only. These snippets may describe a party's argument.
export function reviewPage(html, ecli) {
  const $ = cheerio.load(html);
  if ($('title').text().trim() !== ecli) throw new Error('Unexpected page or ECLI');
  const { fiches, unextractable } = parseJudgementHtml(html);
  const bases = new Set(unextractable);
  for (const fiche of fiches) {
    for (const b of [...fiche.legalBases, ...fiche.missingEliBases]) {
      bases.add(b.legalBasisFR || b.legalBasisNL || b.rawLegalBasisText);
    }
  }
  if (bases.size) return { status: 'structured', citations: [...bases] };

  const fieldset = $('fieldset').filter((_, el) =>
    /^(Texte de la décision|Tekst van de beslissing)/i.test($(el).children('legend').text().trim()));
  if (!fieldset.length) return { status: 'no-text', citations: [] };
  fieldset.find('br').replaceWith('\n');
  const citations = new Map();
  for (const line of fieldset.text().split('\n').map(normalizeWhitespace)) {
    // Limit the excerpt to the reference, not names or introductory details.
    const refs = line.matchAll(/\b(?:articles?|artikelen|artikel|artt?\.)\s+(?:[IVXLCDM]+\.)?\d+(?:[./:-]\d+)*[a-z]*/gi);
    for (const ref of refs) {
      const excerpt = line.slice(ref.index, ref.index + 160);
      const act = excerpt.match(ACT);
      if (!act || /\b(?:articles?|artikelen|artikel|artt?\.)\s+\d/i.test(excerpt.slice(ref[0].length, act.index))) continue;
      const key = ref[0].toLowerCase() + '|' + act[0].toLowerCase();
      if (!citations.has(key)) citations.set(key, excerpt.slice(0, act.index + act[0].length));
    }
  }
  return { status: citations.size ? 'text' : 'no-match', citations: [...citations.values()] };
}

export function retryDelay(header, now = Date.now()) {
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Math.max(60_000, wait || 0);
}
