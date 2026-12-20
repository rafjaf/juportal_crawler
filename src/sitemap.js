import chalk from 'chalk';
import xml2js from 'xml2js';
import { ROBOTS_TXT_URL, RE_LEGAL_PRINCIPLE, RE_PUBLICATION_REF } from './constants.js';
import { logInfo, logWarn, logSuccess, timestamp } from './logger.js';
import { fetchWithRetry } from './fetch.js';
import { normalizeWhitespace, extractLegalBasisKey, extractDateFromBasisText, extractPublicationCounter } from './utils.js';
import { basisArticles, basisLink, incompatibleVolume } from './basis.js';
import { correctEliByDate } from './split_texts.js';
import { classifyRollNumber, extractRollNumberReference } from './roll_number.js';

/**
 * Upgrade bare-number "general" entries to specific articles by finding the
 * publication counter from a two-segment sibling in the same law group.
 *
 * The counter is identified via extractPublicationCounter; if the bare number
 * differs numerically from the counter it must be an article number, not the
 * publication-series reference.  Only upgrades when a counter is found
 * (prudent: leaves ambiguous cases as "general").
 *
 * Mutates the articles array in-place.
 * @param {Array<{article: string, rawText: string}>} articles
 */
function _disambiguateBareNumbers(articles) {
  let counter = null;
  for (const art of articles) {
    const c = extractPublicationCounter(art.rawText);
    if (c !== null) { counter = c; break; }
  }
  if (counter === null) return;
  const counterN = parseInt(counter, 10);
  for (const art of articles) {
    if (art.article !== 'general') continue;
    // Match single-segment bare number: "DATE - N" (no trailing text)
    const m = art.rawText.match(/\d{2}-\d{2}-\d{4}\s*-\s*(\d+)\s*$/);
    if (!m) continue;
    if (parseInt(m[1], 10) !== counterN) art.article = m[1];
  }
}

// ─── robots.txt Parsing ──────────────────────────────────────────────────────

/**
 * Parse robots.txt and extract sitemap index URLs, sorted most recent first.
 */
export async function fetchSitemapIndexUrls() {
  logInfo(`${timestamp()} Fetching robots.txt from ${ROBOTS_TXT_URL}...`);
  const text = await fetchWithRetry(ROBOTS_TXT_URL);
  
  const lines = text.split('\n');
  const sitemapUrls = [];
  
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Sitemap:')) {
      const url = trimmed.replace('Sitemap:', '').trim();
      sitemapUrls.push(url);
    }
  }

  logSuccess(`✔ Found ${sitemapUrls.length} sitemap index URLs in robots.txt`);
  
  if (!sitemapUrls.length) throw new Error('No sitemap indexes in robots.txt');

  // Sort by date descending (most recent first)
  // URL format: .../YYYY/MM/DD/sitemap_index_N.xml
  sitemapUrls.sort((a, b) => {
    const dateA = extractDateFromUrl(a);
    const dateB = extractDateFromUrl(b);
    return dateB.localeCompare(dateA);
  });

  return sitemapUrls;
}

/**
 * Extract a date string (YYYY/MM/DD) from a sitemap URL for sorting.
 */
export function extractDateFromUrl(url) {
  const match = url.match(/\/(\d{4})\/(\d{2})\/(\d{2})\//);
  if (match) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  return '0000-00-00';
}

// ─── Sitemap Index Parsing ───────────────────────────────────────────────────

/**
 * Fetch a sitemap index and return the list of sitemap URLs it contains.
 */
export async function fetchSitemapUrls(sitemapIndexUrl) {
  const xml = await fetchWithRetry(sitemapIndexUrl);
  const result = await xml2js.parseStringPromise(xml, { explicitArray: false });
  
  const sitemapIndex = result.sitemapindex;
  if (sitemapIndex == null) throw new Error('Expected a sitemap index');
  if (!sitemapIndex.sitemap) {
    logWarn(`⚠ No sitemaps found in ${sitemapIndexUrl}`);
    return [];
  }

  // Ensure it's an array
  const sitemaps = Array.isArray(sitemapIndex.sitemap) 
    ? sitemapIndex.sitemap 
    : [sitemapIndex.sitemap];

  if (sitemaps.some(s => !s.loc)) throw new Error('Missing sitemap location');
  return sitemaps.map(s => s.loc);
}

// ─── Sitemap XML Parsing ─────────────────────────────────────────────────────

/**
 * Parse a sitemap XML and extract judgement data.
 * Non-CASS entries return a skipped result. Invalid XML remains retryable.
 */
export async function parseSitemapXml(sitemapUrl) {
  const xml = await fetchWithRetry(sitemapUrl);
  return parseSitemapXmlContent(xml, sitemapUrl);
}

/**
 * Parse sitemap XML that has already been downloaded. Exported separately so
 * both legacy and CAS numbering formats can be covered by offline fixtures.
 */
export async function parseSitemapXmlContent(xml, sitemapUrl = '<inline sitemap>') {
  // Some Juportal roll numbers contain a literal " & " between cases.
  // Limit repair to that exact text pattern, leaving entities and CDATA alone.
  xml = xml.replace(/<ecli:reference\b[^>]*>\s*(?:Rolnummer|Numéro de rôle)[^<]*/gi,
    ref => ref.replace(/\s&(?=\s)/g, ' &amp;'));
  const result = await xml2js.parseStringPromise(xml, {
    explicitArray: false,
    tagNameProcessors: [name => name.replace(/^ecli:/, '')],
    attrNameProcessors: [],
  });

  const urlset = result.urlset;
  if (!urlset || !urlset.url) {
    logWarn(`⚠ No URL entry found in ${sitemapUrl}`);
    throw new Error('Missing judgement metadata');
  }

  const urlEntry = urlset.url;
  const doc = urlEntry.document;
  if (!doc || !doc.metadata) {
    logWarn(`⚠ No ecli:document/metadata found in ${sitemapUrl}`);
    throw new Error('Missing judgement metadata');
  }

  const meta = doc.metadata;

  // ─── Court check ───
  const isVersionOf = meta.isVersionOf;
  const court = isVersionOf?.court;
  if (!court) throw new Error('Missing court');
  if (court !== 'CASS') {
    return { skipped: true, court };
  }

  // ─── ECLI ───
  const ecli = isVersionOf?.$?.value || isVersionOf?.value;

  // Skip conclusions (CONC); only process judgements (ARR)
  if (!ecli) throw new Error('Missing ECLI');
  if (!ecli.includes('ARR')) {
    return { skipped: true, court, ecli };
  }

  // ─── Date ───
  const judgementDate = meta.date;

  // ─── Identifiers (URLs) ───
  // We want the one with type="summarised"
  const identifiers = Array.isArray(meta.identifier) ? meta.identifier : [meta.identifier];
  let judgementUrl = null;
  const judgementUrls = [];
  for (const id of identifiers) {
    if (id?.$?.type === 'summarised') {
      const value = id._ || id;
      if (typeof value === 'string' && !judgementUrls.includes(value)) {
        judgementUrls.push(value);
      }
    }
  }
  judgementUrl = judgementUrls[0] || null;
  // Fallback: use first identifier if no summarised found
  if (!judgementUrl && identifiers.length > 0) {
    const first = identifiers[0];
    judgementUrl = first?._ || first;
    if (typeof judgementUrl === 'string') judgementUrls.push(judgementUrl);
    logWarn(`⚠ No 'summarised' identifier found, using first identifier for ${ecli}`);
  }

  // ─── Abstracts ───
  const abstractsFR = [];
  const abstractsNL = [];
  const rawAbstracts = meta.abstract;
  if (rawAbstracts) {
    const abstracts = Array.isArray(rawAbstracts) ? rawAbstracts : [rawAbstracts];
    for (const abs of abstracts) {
      const lang = abs?.$?.lang;
      const text = normalizeWhitespace(typeof abs === 'string' ? abs : abs?._ || '');
      if (!text) continue;
      if (lang === 'fr') {
        abstractsFR.push(text);
      } else if (lang === 'nl') {
        abstractsNL.push(text);
      }
    }
  }

  // ─── Descriptions (ecli:description — correspond to "Mots libres" / "Vrije woorden" on the page) ───
  let hasXmlDescriptions = false;
  const rawDescriptions = meta.description;
  if (rawDescriptions) {
    const descs = Array.isArray(rawDescriptions) ? rawDescriptions : [rawDescriptions];
    hasXmlDescriptions = descs.some(d => {
      const text = normalizeWhitespace(typeof d === 'string' ? d : d?._ || '');
      return !!text;
    });
  }

  // ─── References: role number, legal bases with ELI ───
  let roleNumber = null;
  const legalBasesWithoutEli = [];
  const unextractable = [];
  const resolved = new Map();
  const cachedLinks = new Map();
  let pending = [];
  let key = null;

  // Defer article parsing until we know if a link follows. A bare number
  // after a date may be a publication counter on a linked reference.
  function flush(link = null) {
    if (!pending.length) return;
    if (link) cachedLinks.set(key, link);
    const eli = link || cachedLinks.get(key);
    const group = [];
    for (const { rawText, lang } of pending) {
      const articles = basisArticles(rawText, !!eli);
      if (!articles.length) unextractable.push(rawText);
      for (const article of articles) group.push({ article, rawText, lang });
    }
    if (eli) _disambiguateBareNumbers(group);
    for (const base of group) {
      const { rawText, article, lang } = base;
      const field = lang === 'nl' ? 'legalBasisNL' : 'legalBasisFR';
      const corrected = correctEliByDate(eli, article, extractDateFromBasisText(rawText));
      if (corrected) {
        if (incompatibleVolume(corrected, article)) {
          unextractable.push(rawText);
          continue;
        }
        const id = article + '|' + corrected;
        if (!resolved.has(id)) resolved.set(id, { ...base, eli: corrected });
        resolved.get(id)[field] = rawText;
      } else {
        legalBasesWithoutEli.push({ article, rawLegalBasisText: key, [field]: rawText });
      }
      logInfo(chalk.gray(`${timestamp()}       Legal basis (XML) | raw="${rawText}" | article=${article} | eli=${corrected || 'MISSING'}`));
    }
    pending = [];
    key = null;
  }

  for (const ref of [meta.reference].flat()) {
    const type = ref?.$?.type;
    if (type !== 'OTHER' && type !== 'ELI') continue;
    const text = normalizeWhitespace(ref?._ || '');
    const lang = ref.$.lang || 'fr';
    if (type === 'ELI' || /^https?:\/\//i.test(text)) {
      const link = basisLink(text);
      if (type === 'ELI' && (!pending.length || !link)) unextractable.push(text);
      flush(link);
      continue;
    }
    const roll = extractRollNumberReference(text);
    if (roll) {
      flush();
      roleNumber = roll;
      continue;
    }
    if (RE_PUBLICATION_REF.test(text) || / - (?:19|20)\d{2}, (?:n°|nr\.|p\.)/i.test(text)) {
      flush();
      continue;
    }
    if (RE_LEGAL_PRINCIPLE.test(text)) {
      flush();
      legalBasesWithoutEli.push({ article: null, rawLegalBasisText: text });
      continue;
    }
    // Ignore journal citations and free prose. Keep unfamiliar dated
    // references for errors.json even if this judgement has no other basis.
    if (!/\s-\s|\d{2}-\d{2}-\d{4}|-\s*Art\./i.test(text)) {
      flush();
      continue;
    }
    const newKey = extractLegalBasisKey(text);
    if (newKey !== key) flush();
    key = newKey;
    pending.push({ rawText: text, lang });
  }
  flush();

  const { rollNumberSystem, matterFromRollNumber } = classifyRollNumber(roleNumber);

  return {
    skipped: false,
    court,
    ecli,
    judgementDate,
    judgementUrl,
    judgementUrls,
    roleNumber,
    rollNumberSystem,
    matterFromRollNumber,
    abstractsFR,
    abstractsNL,
    hasXmlDescriptions,
    legalBases: [...resolved.values()],
    unextractable,
    legalBasesWithoutEli,
  };
}
