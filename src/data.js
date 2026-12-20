import chalk from 'chalk';
import { applicableConstitution, verifiedBasis } from './verified_bases.js';
import { logInfo, logWarn, logSuccess, timestamp } from './logger.js';
import { loadDataFile, saveDataFile, loadMissingEliFile, saveMissingEliFile, appendMissingEli } from './storage.js';
import { eliToFilename, normalizeEliToFrench, normalizeCgiUrl, normalizeArticleNumber, extractDateFromBasisText } from './utils.js';
import { getAllSplitTextElis, articleBelongsToPart, findEliForArticle, findSplitText } from './split_texts.js';

// ─── Data Assembly & Export ───────────────────────────────────────────────────

/**
 * Store judgement data into the appropriate JSON files organized by ELI.
 * 
 * File structure:
 * data/<eli_filename>.json = {
 *   "<article>": {
 *     "<ECLI>": {
 *       court, date, roleNumber, rollNumberSystem, matterFromRollNumber,
 *       judgementUrls, sitemap,
 *       abstractFR, abstractNL
 *     }
 *   }
 * }
 */

/**
 * Merge an incoming value (string or array) into an existing array.
 * - Existing value is normalised to an array (tolerates legacy scalar strings).
 * - The incoming value(s) are appended only if not already present.
 * - Returns null when the result would be an empty array.
 */
function mergeArrays(existing, incoming) {
  const arr = Array.isArray(existing) ? [...existing]
    : (existing ? [existing] : []);
  if (Array.isArray(incoming)) {
    for (const v of incoming) {
      if (v && !arr.includes(v)) arr.push(v);
    }
  } else if (incoming && !arr.includes(incoming)) {
    arr.push(incoming);
  }
  return arr.length > 0 ? arr : null;
}

function metadataValue(incoming, existing, key) {
  return Object.prototype.hasOwnProperty.call(incoming, key) && incoming[key] !== undefined
    ? incoming[key]
    : (existing[key] ?? null);
}

export function mergeJudgement(data, article, judgement, entry, sitemapUrl) {
  if (!data[article]) {
    data[article] = {};
  }

  // Merge with any existing entry so that abstracts accumulated across
  // successive sitemaps or multiple fiches sharing the same ELI+article
  // are never lost.  Abstracts are stored as deduplicated arrays.
  const existing = data[article][judgement.ecli] || {};
  data[article][judgement.ecli] = {
    ...existing,
    court: judgement.court,
    date: judgement.judgementDate,
    roleNumber: judgement.roleNumber ?? existing.roleNumber ?? null,
    rollNumberSystem: metadataValue(judgement, existing, 'rollNumberSystem'),
    matterFromRollNumber: metadataValue(judgement, existing, 'matterFromRollNumber'),
    judgementUrls: mergeArrays(existing.judgementUrls, judgement.judgementUrls || judgement.judgementUrl),
    sitemap: mergeArrays(existing.sitemap, sitemapUrl),
    abstractFR: mergeArrays(existing.abstractFR, entry.abstractFR),
    abstractNL: mergeArrays(existing.abstractNL, entry.abstractNL),
  };
}

export function storeJudgementData(judgement, abstractToBasesMap, sitemapUrl) {
  let saved = 0;
  // abstractToBasesMap: array of { abstractFR?, abstractNL?, legalBases: [{article, eli}] }

  for (const entry of abstractToBasesMap) {
    for (const base of entry.legalBases) {
      if (!base.eli || !base.article) continue;
      if (!applicableConstitution(base.eli, judgement.judgementDate)) {
        logWarn(`Skipping Constitution version outside judgement date for ${judgement.ecli}`);
        continue;
      }

      const filename = eliToFilename(base.eli);
      const data = loadDataFile(filename);

      mergeJudgement(data, base.article, judgement, entry, sitemapUrl);
      saved++;
      logInfo(chalk.gray(`${timestamp()}       Saved | article="${base.article}" | ${filename} | ecli=${judgement.ecli}`));
      saveDataFile(filename, data);
    }
  }
  return saved;
}

export function recordMissingEliData(judgement, abstractToBasesMap, sitemapUrl) {
  let recorded = 0;
  let resolvedSplitTexts = 0;
  let resolvedMissingEli = 0;

  for (const entry of abstractToBasesMap) {
    if (!entry.missingEliBases || entry.missingEliBases.length === 0) continue;

    for (const missing of entry.missingEliBases) {
      const verified = verifiedBasis(missing.rawLegalBasisText, {
        ...missing, date: judgement.judgementDate, abstractFR: entry.abstractFR, abstractNL: entry.abstractNL,
      });
      if (verified) {
        resolvedMissingEli += storeJudgementData(judgement, [{ ...entry, legalBases: [verified] }], sitemapUrl);
        continue;
      }
      // ── 1. Try split_texts.json first ──────────────────────────────────────
      // Many split codes (ancien Code civil, Gerechtelijk Wetboek, …) have
      // their ELIs broken down by article range; resolve directly when possible.
      if (missing.article && missing.article !== 'general') {
        const splitText = findSplitText(missing.rawLegalBasisText || '');
        if (splitText) {
          const dateHint = extractDateFromBasisText(missing.rawLegalBasisText || '') || undefined;
          const resolvedEli = findEliForArticle(splitText, missing.article, dateHint);
          if (resolvedEli) {
            logInfo(chalk.gray(`${timestamp()}       Resolved from split_texts | article="${missing.article}" | eli=${resolvedEli}`));
            storeJudgementData(judgement, [{
              abstractFR: entry.abstractFR || null,
              abstractNL: entry.abstractNL || null,
              legalBases: [{ article: missing.article, eli: resolvedEli }],
            }], sitemapUrl);
            resolvedSplitTexts++;
            continue;
          }
        }
      }

      // ── 2. If missing_eli.json already has a resolved ELI for this key, use it
      // directly instead of re-recording the element as missing.
      const knownEntry = loadMissingEliFile()[missing.rawLegalBasisText];
      if (knownEntry && knownEntry.eli) {
        const normalizedEli = normalizeLegalBasisEli(knownEntry.eli);
        if (normalizedEli && applicableConstitution(normalizedEli, judgement.judgementDate)) {
          const article = normalizeArticleNumber(
            (knownEntry.article != null ? String(knownEntry.article) : null) ?? missing.article ?? ''
          );
          resolvedMissingEli += storeJudgementData(judgement, [{
            abstractFR: entry.abstractFR || null,
            abstractNL: entry.abstractNL || null,
            legalBases: [{ article, eli: normalizedEli }],
          }], sitemapUrl);

          continue;
        }
      }

      appendMissingEli(missing.rawLegalBasisText, {
        ecli: judgement.ecli,
        court: judgement.court,
        date: judgement.judgementDate,
        roleNumber: judgement.roleNumber,
        rollNumberSystem: judgement.rollNumberSystem,
        matterFromRollNumber: judgement.matterFromRollNumber,
        judgementUrls: judgement.judgementUrls || (judgement.judgementUrl ? [judgement.judgementUrl] : []),
        sitemap: sitemapUrl,
        article: missing.article,
        abstractFR: entry.abstractFR || null,
        abstractNL: entry.abstractNL || null,
        legalBasisFR: missing.legalBasisFR || null,
        legalBasisNL: missing.legalBasisNL || null,
      });
      recorded++;
    }
  }

  if (resolvedSplitTexts > 0) {
    logSuccess(`✔ Resolved ${resolvedSplitTexts} missing ELI(s) via split_texts.json`);
  }
  if (resolvedMissingEli > 0) {
    logSuccess(`✔ Resolved ${resolvedMissingEli} missing ELI(s) from verified references`);
  }
  if (recorded > 0) {
    logWarn(`⚠ Recorded ${recorded} legal basis element(s) without ELI into missing_eli.json`);
  }
  return resolvedSplitTexts + resolvedMissingEli;
}

function normalizeLegalBasisEli(eli) {
  if (!eli) return null;
  if (eli.includes('/eli/')) return normalizeEliToFrench(eli);
  if (eli.startsWith('http://') || eli.startsWith('https://')) return normalizeCgiUrl(eli);
  return null;
}

/**
 * Return true when an ELI is a non-canonical article.pl?numac_search= URL
 * that lacks a 'cn' parameter.  These need online resolution to derive the
 * genuine document numac before the filename can be determined.
 *
 * E.g. "…/cgi_loi/article.pl?language=fr&numac_search=2007A15042" is
 * non-canonical; "…/cgi_loi/loi_a1.pl?…&cn=1984112233" is canonical.
 */
function isNonCanonicalArticlePl(eli) {
  if (!eli) return false;
  try {
    const url = new URL(eli);
    return url.pathname.includes('cgi_loi')
        && url.pathname.includes('article.pl')
        && url.searchParams.has('numac_search')
        && !url.searchParams.has('cn');
  } catch { return false; }
}

/**
 * Resolve a non-canonical article.pl?numac_search=XXXX ELI to the canonical
 * document numac by fetching the article page and extracting the
 * "Dossier numéro: YYYY-MM-DD/NN" field.
 *
 * Returns a loi_a1.pl?cn=<canonical_numac> URL understood by eliToFilename(),
 * or the original ELI unchanged when resolution fails.
 */
async function resolveNonCanonicalEli(eli) {
  try {
    const url = new URL(eli);
    const numac = url.searchParams.get('numac_search');
    if (!numac) return eli;
    const pageUrl = `https://www.ejustice.just.fgov.be/cgi_loi/article.pl?language=fr&numac_search=${encodeURIComponent(numac)}&page=1&lg_txt=F&caller=list`;
    const response = await fetch(pageUrl);
    if (!response.ok) return eli;
    const html = await response.text();
    const dossierMatch = html.match(/Dossier\s+num[^:]*:\s*(\d{4})-(\d{2})-(\d{2})\/(\d+)/i);
    if (!dossierMatch) return eli;
    const canonicalNumac = dossierMatch[1] + dossierMatch[2] + dossierMatch[3] + dossierMatch[4];
    if (canonicalNumac === numac) return eli;
    return `https://www.ejustice.just.fgov.be/cgi_loi/loi_a1.pl?language=fr&la=F&table_name=loi&cn=${encodeURIComponent(canonicalNumac)}`;
  } catch {
    return eli;
  }
}

export async function processMissingEliFile() {
  const missing = loadMissingEliFile();
  const keys = Object.keys(missing);

  if (keys.length === 0) {
    logInfo(`${timestamp()} No missing ELI entries found in missing_eli.json`);
    return;
  }

  let processedKeys = 0;
  let reintegratedElements = 0;

  for (const key of keys) {
    const item = missing[key];
    if (!item || !Array.isArray(item.elements) || item.elements.length === 0) continue;
    if (!item.eli) continue;

    // Resolve non-canonical article.pl?numac_search= ELIs (e.g. treaty approval
    // numacs) to the canonical document numac by fetching the dossier number.
    let itemEli = item.eli;
    if (isNonCanonicalArticlePl(itemEli)) {
      itemEli = await resolveNonCanonicalEli(itemEli);
    }

    const normalizedEli = normalizeLegalBasisEli(itemEli);
    if (!normalizedEli) {
      logWarn(`⚠ Invalid ELI/URL for missing key "${key}": ${item.eli}`);
      continue;
    }

    const overrideArticle = (item.article != null) ? String(item.article) : null;

    // Check if this entry is a split text — route each element to the correct ELI part
    const splitText = findSplitText(key);

    const pending = [];
    for (const element of item.elements) {
      const judgement = {
        ecli: element.ecli,
        court: element.court,
        judgementDate: element.date,
        roleNumber: element.roleNumber,
        rollNumberSystem: element.rollNumberSystem,
        matterFromRollNumber: element.matterFromRollNumber,
        judgementUrls: element.judgementUrls,
      };

      const article = normalizeArticleNumber(overrideArticle ?? element.article ?? '');

      // For split texts, resolve to the correct part's ELI based on article
      let eli = normalizedEli;
      if (splitText) {
        const dateHint = extractDateFromBasisText(key) || undefined;
        const correctEli = findEliForArticle(splitText, article, dateHint);
        if (correctEli) eli = correctEli;
      }

      const saved = storeJudgementData(judgement, [{
        abstractFR: element.abstractFR || null,
        abstractNL: element.abstractNL || null,
        legalBases: [{ article, eli }],
      }], element.sitemap);

      if (saved) reintegratedElements++;
      else pending.push(element);
    }

    item.elements = pending;
    processedKeys++;
  }

  saveMissingEliFile(missing);
  logSuccess(`✔ Processed missing_eli.json: ${processedKeys} key(s), ${reintegratedElements} element(s) reintegrated`);

  // ── Reassign misplaced abstracts in split-text data files ──
  reassignSplitTextAbstracts();
}

/**
 * Scan all data files belonging to split texts (codes with multiple ELIs)
 * and move any abstracts whose article falls outside the file's declared
 * range to the correct file.
 */
function reassignSplitTextAbstracts() {
  const allParts = getAllSplitTextElis();
  let movedCount = 0;

  for (const { splitText, part } of allParts) {
    const filename = eliToFilename(part.eli);
    const data = loadDataFile(filename);
    if (!data || Object.keys(data).length === 0) continue;

    const toRemove = []; // [article] keys to delete from this file

    for (const article of Object.keys(data)) {
      if (articleBelongsToPart(article, part)) continue;

      // This article doesn't belong here — find the correct ELI
      const correctEli = findEliForArticle(splitText, article);
      if (!correctEli || correctEli === part.eli) continue;

      // Move all ECLIs under this article to the correct file
      const correctFilename = eliToFilename(correctEli);
      const correctData = loadDataFile(correctFilename);
      if (!correctData[article]) correctData[article] = {};

      for (const [ecli, entry] of Object.entries(data[article])) {
        const existing = correctData[article][ecli] || {};
        correctData[article][ecli] = {
          court: entry.court ?? existing.court,
          date: entry.date ?? existing.date,
          roleNumber: entry.roleNumber ?? existing.roleNumber,
          rollNumberSystem: entry.rollNumberSystem ?? existing.rollNumberSystem ?? null,
          matterFromRollNumber: Object.prototype.hasOwnProperty.call(entry, 'matterFromRollNumber')
            ? entry.matterFromRollNumber
            : (existing.matterFromRollNumber ?? null),
          judgementUrls: mergeArrays(existing.judgementUrls, entry.judgementUrls),
          sitemap: mergeArrays(existing.sitemap, entry.sitemap),
          abstractFR: mergeArrays(existing.abstractFR, entry.abstractFR),
          abstractNL: mergeArrays(existing.abstractNL, entry.abstractNL),
        };
        movedCount++;
      }

      saveDataFile(correctFilename, correctData);
      toRemove.push(article);
    }

    if (toRemove.length > 0) {
      for (const article of toRemove) {
        delete data[article];
      }
      saveDataFile(filename, data);
      logInfo(`  Moved ${toRemove.length} article(s) from ${filename} to correct split-text file(s)`);
    }
  }

  if (movedCount > 0) {
    logSuccess(`✔ Reassigned ${movedCount} ECLI(s) across split-text data files`);
  }
}
