import chalk from 'chalk';
import { logInfo, logWarn, logError, logSuccess, timestamp } from './logger.js';
import { saveSettings } from './storage.js';
import { matchesBasis } from './basis.js';
import { textSimilarity } from './utils.js';
import { parseSitemapXml } from './sitemap.js';
import { fetchJudgementHtml, parseJudgementHtml } from './judgement.js';
import { storeJudgementData, recordMissingEliData } from './data.js';
import { appendParseError, appendLogEntry, appendNoLegalBasis } from './storage.js';

// ─── Phase 1 – Network fetch ─────────────────────────────────────────────────

/**
 * Fetch and parse everything needed for one sitemap URL.
 * Performs all network I/O but writes nothing to disk.
 *
 * Returns a discriminated result object:
 *   { type: 'error',    message }
 *   { type: 'skip',    judgement }
 *   { type: 'filtered', judgement }
 *   { type: 'no-bases', judgement }
 *   { type: 'save',    judgement, abstractToBasesMap }
 *
 * Multiple calls can run concurrently — there is no shared mutable state here.
 */
export async function fetchSitemapResult(sitemapUrl, { knownEclis = null, rollNumberSystem = null } = {}) {
  // ── 1. Parse the sitemap XML (one network round-trip) ─────────────────────
  const allUnextractable = new Set();
  let judgement;
  try {
    judgement = await parseSitemapXml(sitemapUrl);
  } catch (err) {
    logError(`✖ Failed to parse sitemap ${sitemapUrl}: ${err.message}`);
    return { type: 'error', message: err.message };
  }

  if (judgement.skipped) {
    const reason = judgement.court !== 'CASS'
      ? `court: ${judgement.court}, not CASS`
      : `ECLI: ${judgement.ecli}, not ARR`;
    logInfo(chalk.gray(`${timestamp()}     Skipped (${reason})`));
    return { type: 'skip', judgement };
  }

  // Used by targeted backfills. Apply this immediately after parsing the
  // sitemap so non-matching judgments never trigger a judgment-page fetch.
  if (rollNumberSystem && judgement.rollNumberSystem !== rollNumberSystem) {
    return { type: 'filtered', judgement };
  }

  // ── --redo: skip if ECLI already has data saved ───────────────────────────
  if (knownEclis && judgement.ecli && knownEclis.has(judgement.ecli)) {
    logInfo(chalk.gray(`${timestamp()}     Skipped (already has data): ${judgement.ecli}`));
    return { type: 'skip', judgement };
  }

  // ── 2. CASS judgement ─────────────────────────────────────────────────────
  logInfo(`${timestamp()}     ${chalk.bold('CASS')} | ${judgement.ecli} | ${judgement.judgementDate} | ${judgement.roleNumber || 'N/A'}`);
  logInfo(`${timestamp()}     Abstracts: FR=${judgement.abstractsFR.length}, NL=${judgement.abstractsNL.length} | Legal bases: ${judgement.legalBases.length}`);

  const xmlMissingEli = judgement.legalBasesWithoutEli || [];
  for (const raw of judgement.unextractable) allUnextractable.add(raw);
  const noXmlBases = !judgement.legalBases.length && !xmlMissingEli.length;
  const hasAbstract = [...judgement.abstractsFR, ...judgement.abstractsNL].some(
    text => !/^(?:pas encore disponible|nog niet beschikbaar)[.!]?$/i.test(text)
  );
  if (noXmlBases && !allUnextractable.size && (!hasAbstract || !judgement.judgementUrl)) {
    // A separate throttled review checks these pages without making a
    // second request for every placeholder in the scheduled crawl.
    return { type: 'no-bases', judgement };
  }
  if (judgement.legalBases.length === 0 && xmlMissingEli.length) {
    logWarn(`⚠ No legal bases with ELI for ${judgement.ecli} — will record ${xmlMissingEli.length} missing ELI entry(s)`);
  }

  // ── 3. Build abstract-to-legal-basis mapping (may need a second HTTP fetch) ─
  let abstractToBasesMap;
  const totalAbstracts = Math.max(judgement.abstractsFR.length, judgement.abstractsNL.length);

  if (totalAbstracts <= 1) {
    const resolvedBases = [...judgement.legalBases];
    let stillMissingEliBases = [...xmlMissingEli];

    // Download the HTML page when: (a) XML is missing ELI links (HTML often carries
    // proper hyperlinks), or (b) no XML abstract found but the XML has description
    // elements (ecli:description) — those correspond to "Mots libres"/"Vrije woorden"
    // on the page and can serve as a fallback abstract for old-format judgements.
    const hasNoXmlAbstract = judgement.abstractsFR.length === 0 && judgement.abstractsNL.length === 0;
    const fetchForMotsLibres = hasNoXmlAbstract && judgement.hasXmlDescriptions;
    let htmlFiche = null;
    if (noXmlBases || xmlMissingEli.length > 0 || fetchForMotsLibres || allUnextractable.size) {
      const reason = fetchForMotsLibres ? 'No XML abstract' : 'Incomplete XML legal bases';
      logInfo(`${timestamp()}     ${chalk.yellow(reason)} → downloading judgement page...`);
      try {
        const html = await fetchJudgementHtml(judgement.judgementUrl);
        const { fiches, unextractable: ux1 } = parseJudgementHtml(html);
        for (const text of ux1) allUnextractable.add(text);
        // With no XML summary, distinct HTML fiches cannot share the
        // first fiche's abstract. Keep each row with its own text.
        if (hasNoXmlAbstract && noXmlBases && fiches.length > 1) {
          const mapped = fiches.filter(f => f.legalBases.length || f.missingEliBases.length).map(f => ({
            abstractFR: (f.language === 'fr' && f.abstract) || f.motsLibresFR || null,
            abstractNL: (f.language === 'nl' && f.abstract) || f.motsLibresNL || null,
            legalBases: f.legalBases,
            missingEliBases: f.missingEliBases,
          }));
          if (mapped.length) {
            return { type: 'save', judgement, abstractToBasesMap: mapped, unextractable: allUnextractable };
          }
        }
        htmlFiche = fiches.length === 1 ? fiches[0] : null;
        const htmlBases = fiches.flatMap(f => f.legalBases);
        for (const base of htmlBases) {
          if (!resolvedBases.some(b => b.eli === base.eli && b.article === base.article)) {
            resolvedBases.push(base);
          }
        }
        stillMissingEliBases = xmlMissingEli.filter(m => !resolvedBases.some(b => matchesBasis(m, b)));
        for (const m of fiches.flatMap(f => f.missingEliBases)) {
          if (!resolvedBases.some(b => matchesBasis(m, b)) &&
              !stillMissingEliBases.some(x => x.article === m.article && x.rawLegalBasisText === m.rawLegalBasisText)) {
            stillMissingEliBases.push(m);
          }
        }
      } catch (err) {
        logWarn(`⚠ Failed to download judgement page (${judgement.ecli}): ${err.message}`);
      }
    }

    if (noXmlBases && !resolvedBases.length && !stillMissingEliBases.length) {
      return { type: 'no-bases', judgement, unextractable: allUnextractable };
    }
    abstractToBasesMap = [{
      abstractFR: judgement.abstractsFR[0] || (htmlFiche?.language === 'fr' && htmlFiche.abstract) || htmlFiche?.motsLibresFR || null,
      abstractNL: judgement.abstractsNL[0] || (htmlFiche?.language === 'nl' && htmlFiche.abstract) || htmlFiche?.motsLibresNL || null,
      legalBases: resolvedBases,
      missingEliBases: stillMissingEliBases,
    }];
    logInfo(chalk.gray(`${timestamp()}     Single abstract → all legal bases share it`));
  } else {
    logInfo(`${timestamp()}     ${chalk.yellow('Multiple abstracts detected')} → downloading judgement page for precise mapping...`);
    try {
      const html = await fetchJudgementHtml(judgement.judgementUrl);
      const { fiches, unextractable: ux2 } = parseJudgementHtml(html);
      for (const text of ux2) allUnextractable.add(text);
      const fichesWithData = fiches.filter(f => (f.legalBases.length > 0) || (f.missingEliBases && f.missingEliBases.length > 0));

      if (fichesWithData.length === 0) {
        logWarn(`⚠ No fiches with legal bases found on judgement page for ${judgement.ecli}`);
        logWarn(`  Falling back: assigning all abstracts to all legal bases`);
        abstractToBasesMap = [{
          abstractFR: judgement.abstractsFR.join(' | '),
          abstractNL: judgement.abstractsNL.join(' | '),
          legalBases: judgement.legalBases,
          missingEliBases: xmlMissingEli,
        }];
      } else {
        abstractToBasesMap = [];
        const usedFR = new Set();
        const usedNL = new Set();

        for (const fiche of fichesWithData) {
          const ficheAbstract = fiche.abstract;
          let bestIdx = null;
          let bestScore = 0;

          for (let fi = 0; fi < judgement.abstractsFR.length; fi++) {
            if (usedFR.has(fi)) continue;
            const score = textSimilarity(ficheAbstract, judgement.abstractsFR[fi]);
            if (score > bestScore) { bestScore = score; bestIdx = fi; }
          }
          for (let ni = 0; ni < judgement.abstractsNL.length; ni++) {
            if (usedNL.has(ni)) continue;
            const score = textSimilarity(ficheAbstract, judgement.abstractsNL[ni]);
            if (score > bestScore) { bestScore = score; bestIdx = ni; }
          }

          let abstractFR = null;
          let abstractNL = null;
          if (bestIdx !== null && bestScore > 0.2) {
            if (bestIdx < judgement.abstractsFR.length) { abstractFR = judgement.abstractsFR[bestIdx]; usedFR.add(bestIdx); }
            if (bestIdx < judgement.abstractsNL.length) { abstractNL = judgement.abstractsNL[bestIdx]; usedNL.add(bestIdx); }
          } else {
            logWarn(`⚠ Low confidence abstract match (score=${bestScore.toFixed(2)}) for fiche in ${judgement.ecli}`);
          }

          if (fiche.language === 'fr') abstractFR ||= fiche.abstract || null;
          if (fiche.language === 'nl') abstractNL ||= fiche.abstract || null;
          // A fiche may lack its hyperlink even when XML supplies it.
          const legalBases = [...fiche.legalBases];
          const missingEliBases = fiche.missingEliBases.filter(m => {
            const matches = judgement.legalBases.filter(b => matchesBasis(m, b));
            if (matches.length !== 1) return true;
            legalBases.push(matches[0]);
            return false;
          });
          abstractToBasesMap.push({
            abstractFR,
            abstractNL,
            legalBases,
            missingEliBases,
          });
        }
        // Keep orphaned XML references visible without inventing a fiche.
        const linked = abstractToBasesMap.flatMap(f => f.legalBases);
        const missing = abstractToBasesMap.flatMap(f => f.missingEliBases);
        for (const b of judgement.legalBases) {
          if (!linked.some(x => x.eli === b.eli && x.article === b.article)) allUnextractable.add(b.rawText);
        }
        for (const m of xmlMissingEli) {
          if (!linked.some(x => matchesBasis(m, x)) &&
              !missing.some(x => x.article === m.article && x.rawLegalBasisText === m.rawLegalBasisText)) {
            allUnextractable.add(m.legalBasisFR || m.legalBasisNL || m.rawLegalBasisText);
          }
        }
        logSuccess(`✔ Parsed ${fiches.length} fiches (${fichesWithData.length} with legal bases data) from judgement page`);
      }
    } catch (err) {
      logError(`✖ Failed to download judgement page for ${judgement.ecli}: ${err.message}`);
      logWarn(`  Falling back: assigning all abstracts to all legal bases`);
      abstractToBasesMap = [{
        abstractFR: judgement.abstractsFR.join(' | '),
        abstractNL: judgement.abstractsNL.join(' | '),
        legalBases: judgement.legalBases,
        missingEliBases: xmlMissingEli,
      }];
    }
  }

  if (!abstractToBasesMap.some(f => f.legalBases.length || f.missingEliBases.length)) {
    return { type: 'no-bases', judgement, unextractable: allUnextractable };
  }
  return { type: 'save', judgement, abstractToBasesMap, unextractable: allUnextractable };
}

// ─── Phase 2 – Serialised commit (disk writes) ───────────────────────────────

/**
 * Write the result from fetchSitemapResult to disk and update counters.
 * MUST be called from a SerialQueue to prevent concurrent read-modify-write
 * races on the same ELI data files.
 *
 * Updates counters in-place. Returns true on success, false on error.
 * When markProcessed is true the URL is pushed to settings.processedSitemaps.
 */
export function commitSitemapResult(result, sitemapUrl, settings, counters, { markProcessed = true, log = false } = {}) {
  const markDone = () => {
    if (markProcessed) {
      settings.processedSitemaps.push(sitemapUrl);
      saveSettings(settings);
    }
  };

  if (result.type === 'error') {
    counters.errorCount++;
    return false;
  }

  for (const raw of result.unextractable || []) appendParseError(sitemapUrl, raw);
  if (result.type === 'no-bases') {
    const j = result.judgement;
    logWarn(`⚠ No legal bases found for ${j.ecli} — skipping data export`);
    appendNoLegalBasis({
      ecli: j.ecli, court: j.court, date: j.judgementDate,
      url: j.judgementUrl, urls: j.judgementUrls, roleNumber: j.roleNumber,
      rollNumberSystem: j.rollNumberSystem, matterFromRollNumber: j.matterFromRollNumber,
      sitemap: sitemapUrl,
    });
  }
  if (result.type === 'no-bases' || result.type === 'filtered') {
    markDone();
    return true;
  }

  if (result.type === 'skip') {
    counters.skippedCourt++;
    markDone();
    return true;
  }

  // type === 'save'
  const { judgement, abstractToBasesMap } = result;
  try {
    const resolved = recordMissingEliData(judgement, abstractToBasesMap, sitemapUrl);
    const saved = storeJudgementData(judgement, abstractToBasesMap, sitemapUrl);
    if (resolved || saved) {
      counters.savedJudgements++;
      logSuccess(`✔ Saved data for ${judgement.ecli}`);
    }

    // Append log entry when --log is active
    if (log) {
      const allBases = abstractToBasesMap.flatMap(entry =>
        (entry.legalBases || []).map(b => ({
          article: b.article,
          eli: b.eli || null,
          legalBasisFR: b.legalBasisFR || null,
          legalBasisNL: b.legalBasisNL || null,
        }))
      );
      const allMissing = abstractToBasesMap.flatMap(entry =>
        (entry.missingEliBases || []).map(m => ({
          article: m.article,
          rawLegalBasisText: m.rawLegalBasisText || null,
          legalBasisFR: m.legalBasisFR || null,
          legalBasisNL: m.legalBasisNL || null,
        }))
      );
      appendLogEntry({
        ecli: judgement.ecli,
        court: judgement.court,
        date: judgement.judgementDate,
        roleNumber: judgement.roleNumber,
        rollNumberSystem: judgement.rollNumberSystem,
        matterFromRollNumber: judgement.matterFromRollNumber,
        judgementUrls: judgement.judgementUrls,
        sitemap: sitemapUrl,
        abstracts: abstractToBasesMap.map(e => ({
          abstractFR: e.abstractFR || null,
          abstractNL: e.abstractNL || null,
        })),
        legalBases: allBases,
        missingEliBases: allMissing,
      });
    }
  } catch (err) {
    logError(`✖ Failed to save data for ${judgement.ecli}: ${err.message}`);
    counters.errorCount++;
    return false;
  }

  markDone();
  return true;
}

// ─── Convenience wrapper (used by targeted single-URL runs) ─────────────────

/**
 * Sequential fetch + commit in one call.
 * Used for targeted runs (node index.js <url>) where concurrency is not needed.
 * Updates counters in-place. Returns true on success, false on error.
 * When markProcessed is true the URL is added to settings.processedSitemaps.
 */
export async function processSingleSitemapUrl(sitemapUrl, settings, counters, { markProcessed = true, log = false, knownEclis = null } = {}) {
  const result = await fetchSitemapResult(sitemapUrl, { knownEclis });
  return commitSitemapResult(result, sitemapUrl, settings, counters, { markProcessed, log });
}
