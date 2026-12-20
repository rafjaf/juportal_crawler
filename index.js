#!/usr/bin/env node

/**
 * Juportal Crawler
 * 
 * Crawls the Juportal website (juportal.be) to extract structured legal data
 * from Belgian Court of Cassation (CASS) judgements.
 * 
 * Data is extracted from sitemaps listed in robots.txt, processed from most 
 * recent to oldest. Results are exported as JSON files organized by ELI.
 */

import chalk from 'chalk';
import readline from 'node:readline';
import { logInfo, logSuccess, logWarn, logError, logFatal, timestamp } from './src/logger.js';
import { ensureDataDir, loadSettings, saveSettings, loadErrorsFile, saveErrorsFile, appendMissingEli, flushAll, buildProcessedEcliSet } from './src/storage.js';
import { fetchSitemapIndexUrls, extractDateFromUrl, fetchSitemapUrls } from './src/sitemap.js';
import { processSingleSitemapUrl, fetchSitemapResult, commitSitemapResult } from './src/processor.js';
import { processMissingEliFile } from './src/data.js';
import { progress } from './src/progress.js';
import { SITEMAP_CONCURRENCY, LOG_FILE } from './src/constants.js';
import { Semaphore, SerialQueue } from './src/concurrency.js';
import { extractOldStyleArticle, extractLegalBasisKey } from './src/utils.js';
import { findMissingEli } from './src/find_missing_eli.js';
import { fixArticlesFromLog } from './src/fix_articles.js';
import { addRelated } from './src/add_related.js';
import { fixTpcpp } from './src/fix_tpcpp.js';
import { sortRelated } from './src/sort_related.js';
import fs from 'fs';

// ─── Graceful shutdown ───────────────────────────────────────────────────────

// Flush deferred in-memory stores on any exit path (normal return, Ctrl+C,
// process.exit(), or SIGTERM from the scheduler).
process.on('exit', flushAll);
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => {
  progress.finish();
  flushAll();
  process.exit(0);
});

// ─── Listen for 'q' keypress to quit gracefully ──────────────────────────────

/**
 * Listen for the user to press 'q' / 'Q' / Ctrl+C to exit and flushall.
 * Tries to enter raw mode so individual keypresses are captured without
 * requiring the user to press Enter.
 */
function setupQuitListener() {
  const stdin = process.stdin;

  if (!stdin || !stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    return;
  }

  try {
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    // Prevent the stdin stream from keeping the program alive
    // when all other tasks are completed.
    stdin.unref();
  } catch {
    return;
  }

  const onKeypress = (str, key) => {
    if ((key && key.ctrl && key.name === 'c') || (key && key.name === 'q') || (str && str.toLowerCase() === 'q')) {
      progress.finish();
      flushAll();
      process.exit(0);
    }
  };

  stdin.on('keypress', onKeypress);
}

function localIsoDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function readDateOption(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) {
    throw new Error(`${flag} requires a date in YYYY-MM-DD format`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${flag} is not a valid calendar date: ${value}`);
  }
  return value;
}

/**
 * Revisit publication-date sitemap indexes and process only judgments using
 * the new YY/CAS/NNNN roll-number system. Existing records are merged by ECLI,
 * so this also adds a later FR/NL variant without overwriting the first one.
 */
async function backfillCasJudgements({ from, to, logEnabled }) {
  const settings = loadSettings(); // read-only: a backfill must not alter crawl checkpoints
  const allIndexUrls = await fetchSitemapIndexUrls();
  const sitemapIndexUrls = allIndexUrls.filter(url => {
    const date = extractDateFromUrl(url);
    return date >= from && date <= to;
  });

  logInfo(`${timestamp()} ${chalk.bold('CAS backfill:')} publication dates ${from} through ${to}`);
  logInfo(`${timestamp()} Found ${sitemapIndexUrls.length} sitemap index(es) in range.`);
  progress.configure(sitemapIndexUrls.length, sitemapIndexUrls.length, SITEMAP_CONCURRENCY);

  let savedJudgements = 0;
  let skippedCourt = 0;
  let errorCount = 0;

  for (let index = 0; index < sitemapIndexUrls.length; index++) {
    const sitemapIndexUrl = sitemapIndexUrls[index];
    const date = extractDateFromUrl(sitemapIndexUrl);
    logInfo(`\n${timestamp()} ${chalk.bold(`[${index + 1}/${sitemapIndexUrls.length}]`)} Processing publication date: ${chalk.cyan(date)}`);

    let sitemapUrls;
    try {
      sitemapUrls = await fetchSitemapUrls(sitemapIndexUrl);
    } catch (err) {
      logError(`✖ Failed to fetch sitemap index ${sitemapIndexUrl}: ${err.message}`);
      errorCount++;
      progress.endIndex();
      continue;
    }

    progress.beginIndex(sitemapUrls.length);
    const sem = new Semaphore(SITEMAP_CONCURRENCY);
    const serialQ = new SerialQueue();

    await Promise.all(sitemapUrls.map((sitemapUrl, sitemapIndex) => (async () => {
      await sem.acquire();
      let result;
      const fetchStart = Date.now();
      try {
        logInfo(`${timestamp()}   [${sitemapIndex + 1}/${sitemapUrls.length}] Fetching: ${sitemapUrl}`);
        result = await fetchSitemapResult(sitemapUrl, { rollNumberSystem: 'CAS' });
      } finally {
        sem.release();
      }
      const fetchMs = Date.now() - fetchStart;

      await serialQ.enqueue(() => {
        const counters = { skippedCourt, savedJudgements, errorCount };
        commitSitemapResult(result, sitemapUrl, settings, counters, {
          markProcessed: false,
          log: logEnabled,
        });
        skippedCourt = counters.skippedCourt;
        savedJudgements = counters.savedJudgements;
        errorCount = counters.errorCount;
        progress.currentIndexDone++;
        progress.recordSitemapTime(fetchMs);
      });
    })()));

    logSuccess(`✔ Completed publication date: ${date}`);
    progress.endIndex();
  }

  progress.finish();
  logSuccess(`CAS backfill complete — judgments saved or merged: ${savedJudgements}`);
  if (errorCount > 0) logError(`Errors: ${errorCount}`);
  flushAll();
}

// ─── Fix Articles From Log ─── see src/fix_articles.js ──────────────────────

// ─── Main Crawling Logic ─────────────────────────────────────────────────────

async function main() {
  const packageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8'));
  const version = packageJson.version;
  
  console.log(chalk.bold.cyan('\n╔══════════════════════════════════════════╗'));
  console.log(chalk.bold.cyan(`║         JUPORTAL CRAWLER v${version.padEnd(14, ' ')} ║`));
  console.log(chalk.bold.cyan('╚══════════════════════════════════════════╝\n'));

  ensureDataDir();

  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(chalk.bold('Usage:') + '  node index.js [option]\n');
    console.log(chalk.bold('Options:'));
    console.log(`  ${chalk.cyan('<url>')}                    Process a single sitemap or sitemap index URL,`);
    console.log(`                            bypassing the already-processed check.`);
    console.log(`                            Accepts individual sitemap XML URLs or`);
    console.log(`                            sitemap_index XML URLs (all children are processed).`);
    console.log(`  ${chalk.cyan('--process-missing-eli')}    Re-process entries in missing_eli.json that now`);
    console.log(`                            have an ELI assigned, integrating them into the data files.`);
    console.log(`  ${chalk.cyan('--fix-errors')}             Re-process every sitemap listed in errors.json using`);
    console.log(`                            the latest algorithm. Entries that are now successfully`);
    console.log(`                            parsed are removed from errors.json.`);
    console.log(`  ${chalk.cyan('--find-missing-eli')}      Search for the correct ELI of each entry in`);
    console.log(`                            missing_eli.json by consulting log.json and the`);
    console.log(`                            ejustice.be website. Interactive (yes/no/all/quit).`);
    console.log(`  ${chalk.cyan('--find-missing-eli <key>')} Same as above, but skips all entries before`);
    console.log(`                            <key> and runs in auto mode (high-confidence proposals`);
    console.log(`                            are applied automatically, others are skipped).`);
    console.log(`                            The key is the main key in missing_eli.json, e.g.:`);
    console.log(`                            ${chalk.gray('"Traité ou Convention internationale - 26-10-1973"')}`);
    console.log(`                            (quotes are optional in most shells).`);
    console.log(`  ${chalk.cyan('--fix-articles-from-log')} Review log.json entries where article="general" was`);
    console.log(`                            detected, and re-analyse them using the improved`);
    console.log(`                            old-style article detection. Corrections are applied`);
    console.log(`                            to data files and missing_eli.json interactively.`);
    console.log(`  ${chalk.cyan('--add-related <file>')}    Read an article-mapping JSON file and inject`);
    console.log(`                            cross-references into the target ELI data files.`);
    console.log(`                            The mapping file must have "from", "to" and "articles"`);
    console.log(`                            keys (see old_to_new_civil_code_mapping.full.json).`);
    console.log(`  ${chalk.cyan('--sort-related <ELI> <art>')} For each judgement mapped to <art> via the equivalence`);
    console.log(`                            table of <ELI>, ask the LLM whether the judgement truly`);
    console.log(`                            pertains to that article or should be reclassified, then`);
    console.log(`                            write a "relatedArticle" key on the judgement record.`);
    console.log(`                            Only the ELI ${chalk.gray('https://…/eli/loi/2024/02/27/2024A01600/justel')}`);
    console.log(`                            is currently supported. Example:`);
    console.log(`                            ${chalk.gray('node index.js --sort-related https://…/2024A01600/justel 6.5')}`);
  console.log(`  ${chalk.cyan('--fix-tpcpp')}              Re-examine CIC first-part data (1808111701) for`);
    console.log(`                            articles 8–32 and move entries that actually belong`);
    console.log(`                            to the TPCPP (1878041750) based on the law date`);
    console.log(`                            in the original sitemap.`);
    console.log(`  ${chalk.cyan('--redo')}                   Re-crawl all sitemaps from robots.txt, ignoring the list`);
    console.log(`                            of already-processed entries in settings.json.`);
    console.log(`                            Judgements that already have data in data/ (detected by`);
    console.log(`                            their ECLI) are skipped automatically.  Use this to`);
    console.log(`                            backfill judgements previously missed due to detection`);
    console.log(`                            bugs (e.g. old-style legal bases).`);
    console.log(`  ${chalk.cyan('--backfill-cas')}           Re-query publication-date sitemap indexes for CAS roll`);
    console.log(`                            numbers only. Defaults to 2026-06-15 through today.`);
    console.log(`                            Optional bounds: --from YYYY-MM-DD --to YYYY-MM-DD.`);
    console.log(`  ${chalk.cyan('--log')}                    Log each saved judgement to log.json with full detail`);
    console.log(`                            (for debugging / auditing the crawl logic).`);
    console.log(`  ${chalk.cyan('--help')}, ${chalk.cyan('-h')}             Show this help message.\n`);
    console.log(chalk.bold('Default (no arguments):'));
    console.log(`  Fetches all sitemap indexes from robots.txt and crawls them from`);
    console.log(`  most recent to oldest, skipping already-processed entries.\n`);
    return;
  }

  if (process.argv.includes('--process-missing-eli')) {
    await processMissingEliFile();
    flushAll();
    return;
  }

  if (process.argv.includes('--fix-errors')) {
    const logEnabled = process.argv.includes('--log');
    const originalErrors = loadErrorsFile();
    const errorSitemapUrls = Object.keys(originalErrors);

    if (errorSitemapUrls.length === 0) {
      logInfo('No entries in errors.json — nothing to fix.');
      return;
    }

    logInfo(`Found ${errorSitemapUrls.length} sitemap(s) with parse errors to reprocess.`);

    // Build a sitemapUrl → log-entry map from log.json so we can resolve errors
    // offline without re-fetching from juportal.  log.json is only populated
    // when --log was used on a previous run, so silently fall back to network
    // for any URL that has no log entry.
    const sitemapToLogEntry = new Map();
    try {
      const logData = JSON.parse(fs.readFileSync(LOG_FILE, 'utf-8'));
      for (const entry of Object.values(logData)) {
        if (entry.sitemap && !sitemapToLogEntry.has(entry.sitemap)) {
          sitemapToLogEntry.set(entry.sitemap, entry);
        }
      }
      if (sitemapToLogEntry.size > 0) {
        logInfo(chalk.gray(`  Loaded ${sitemapToLogEntry.size} log entries — offline resolution available.`));
      }
    } catch {
      logInfo(chalk.gray(`  No log.json found — will use network for all entries.`));
    }

    // Keep unvisited entries in the cache if the user quits mid-run.
    saveErrorsFile({ ...originalErrors });

    const settings = loadSettings();
    let fixedCount = 0;
    let partialCount = 0;
    let unchangedCount = 0;
    let networkErrorCount = 0;
    let offlineCount = 0;

    for (let i = 0; i < errorSitemapUrls.length; i++) {
      const sitemapUrl = errorSitemapUrls[i];
      const originalTexts = originalErrors[sitemapUrl];
      logInfo(`\n${timestamp()} ${chalk.bold(`[${i + 1}/${errorSitemapUrls.length}]`)} Reprocessing: ${chalk.cyan(sitemapUrl)}`);
      logInfo(chalk.gray(`  Had ${originalTexts.length} error(s): ${originalTexts.slice(0, 2).join(' | ')}${originalTexts.length > 2 ? ` (+${originalTexts.length - 2} more)` : ''}`));

      // ── Offline resolution via log.json ────────────────────────────────────
      // When the judgement was previously crawled with --log, we already have
      // all the context we need.  Re-apply the current article-detection
      // algorithm to the stored raw texts without touching the network.
      const logEntry = sitemapToLogEntry.get(sitemapUrl);
      if (logEntry) {
        logInfo(chalk.gray(`  Found in log.json (${logEntry.ecli}) — attempting offline resolution…`));
        const stillUnparseable = [];
        let offlineFixed = 0;

        for (const rawText of originalTexts) {
          // A sitemap URL can be reused. Require the exact row in the
          // logged judgement, not just the same URL.
          const sameRow = (logEntry.missingEliBases || [])
            .find(b => b.legalBasisFR === rawText || b.legalBasisNL === rawText);
          const oldStyleArticles = sameRow && extractOldStyleArticle(rawText);
          if (oldStyleArticles) {
            const lawKey = extractLegalBasisKey(rawText);
            // Use the single abstract when unambiguous; null for multi-fiche judgements.
            const abstracts = logEntry.abstracts || [];
            const abstractFR = abstracts.length === 1 ? (abstracts[0].abstractFR || null) : null;
            const abstractNL = abstracts.length === 1 ? (abstracts[0].abstractNL || null) : null;
            for (const art of oldStyleArticles) {
              appendMissingEli(lawKey, {
                ecli: logEntry.ecli,
                court: logEntry.court,
                date: logEntry.date,
                roleNumber: logEntry.roleNumber,
                rollNumberSystem: logEntry.rollNumberSystem ?? null,
                matterFromRollNumber: Object.prototype.hasOwnProperty.call(logEntry, 'matterFromRollNumber')
                  ? logEntry.matterFromRollNumber
                  : null,
                judgementUrls: logEntry.judgementUrls || [],
                sitemap: sitemapUrl,
                article: art,
                abstractFR,
                abstractNL,
                legalBasisFR: sameRow.legalBasisFR,
                legalBasisNL: sameRow.legalBasisNL,
              });
            }
            offlineFixed++;
            logSuccess(chalk.gray(`  ✔ Offline: article(s) [${oldStyleArticles.join(', ')}] from "${rawText}"  →  missing_eli.json`));
          } else {
            stillUnparseable.push(rawText);
          }
        }

        const currentErrors = loadErrorsFile();
        if (stillUnparseable.length) currentErrors[sitemapUrl] = stillUnparseable;
        else delete currentErrors[sitemapUrl];
        saveErrorsFile(currentErrors);

        if (offlineFixed > 0 && stillUnparseable.length === 0) {
          logSuccess(`✔ All ${originalTexts.length} error(s) resolved offline.`);
          fixedCount++;
          offlineCount++;
        } else if (offlineFixed > 0) {
          logWarn(`⚠ Partially fixed offline: ${offlineFixed}/${originalTexts.length} resolved, ${stillUnparseable.length} still unparseable.`);
          partialCount++;
          offlineCount++;
        } else {
          logInfo(chalk.gray(`  No offline improvement — ${stillUnparseable.length} error(s) remain.`));
          unchangedCount++;
        }
        continue; // skip network fetch
      }

      // ── Network re-fetch (no log entry found) ──────────────────────────────
      const counters = { skippedCourt: 0, savedJudgements: 0, errorCount: 0 };
      const result = await fetchSitemapResult(sitemapUrl);
      if (result.type !== 'save') {
        if (result.type === 'error') networkErrorCount++;
        else unchangedCount++;
        continue;
      }
      // Only remove rows that were actually found and parsed again. A
      // changed sitemap or a different language may omit the old row.
      const bases = result.abstractToBasesMap.flatMap(f => [...f.legalBases, ...f.missingEliBases]);
      const retained = originalTexts.filter(text => !bases.some(b =>
        b.legalBasisFR === text || b.legalBasisNL === text));
      const pending = loadErrorsFile();
      if (retained.length) pending[sitemapUrl] = retained;
      else delete pending[sitemapUrl];
      const success = commitSitemapResult(result, sitemapUrl, settings, counters, { markProcessed: false, log: logEnabled });

      if (!success && counters.errorCount > 0) {
        // Network or fatal error — restore original errors for this URL so they
        // are not silently lost.
        logError(`✖ Network/processing error — restoring original errors for ${sitemapUrl}`);
        const currentErrors = loadErrorsFile();
        currentErrors[sitemapUrl] = originalTexts;
        saveErrorsFile(currentErrors);
        networkErrorCount++;
        continue;
      }

      const newErrors = loadErrorsFile();
      const remainingTexts = newErrors[sitemapUrl] || [];
      const fixedTexts = originalTexts.filter(t => !remainingTexts.includes(t));

      if (remainingTexts.length === 0) {
        logSuccess(`✔ All ${originalTexts.length} error(s) resolved.`);
        fixedCount++;
      } else if (fixedTexts.length > 0) {
        logWarn(`⚠ Partially fixed: ${fixedTexts.length}/${originalTexts.length} error(s) resolved, ${remainingTexts.length} remain.`);
        partialCount++;
      } else {
        logInfo(chalk.gray(`  No improvement — ${remainingTexts.length} error(s) remain.`));
        unchangedCount++;
      }
    }

    console.log(chalk.bold.cyan('\n╔══════════════════════════════════════════╗'));
    console.log(chalk.bold.cyan('║       FIX-ERRORS COMPLETE            ║'));
    console.log(chalk.bold.cyan('╚══════════════════════════════════════════╝'));
    logSuccess(`  Fully fixed:      ${fixedCount}${offlineCount > 0 ? chalk.gray(` (${offlineCount} offline, no network used)`) : ''}`);
    if (partialCount > 0) logWarn(`  Partially fixed:  ${partialCount}`);
    logInfo(`  Unchanged:        ${unchangedCount}`);
    if (networkErrorCount > 0) logError(`  Network errors:   ${networkErrorCount}`);
    logInfo('');
    flushAll();
    return;
  }

  if (process.argv.includes('--find-missing-eli')) {
    const flagIdx = process.argv.indexOf('--find-missing-eli');
    const nextArg = process.argv[flagIdx + 1];
    // Accept an optional key argument (with or without surrounding quotes)
    const startKey = (nextArg && !nextArg.startsWith('--'))
      ? nextArg.replace(/^["']|["']$/g, '')
      : null;
    await findMissingEli(startKey);
    flushAll();
    return;
  }

  if (process.argv.includes('--fix-articles-from-log')) {
    await fixArticlesFromLog();
    return;
  }

  if (process.argv.includes('--sort-related')) {
    const flagIdx = process.argv.indexOf('--sort-related');
    const eli = process.argv[flagIdx + 1];
    const article = process.argv[flagIdx + 2];
    if (!eli || eli.startsWith('--') || !article || article.startsWith('--')) {
      logError('--sort-related requires two arguments: <ELI> <article>');
      logError('  Example: node index.js --sort-related https://www.ejustice.just.fgov.be/eli/loi/2024/02/27/2024A01600/justel 6.5');
      process.exit(1);
    }
    await sortRelated(eli, article);
    return;
  }

  if (process.argv.includes('--fix-tpcpp')) {
    await fixTpcpp();
    flushAll();
    return;
  }

  if (process.argv.includes('--add-related')) {
    const flagIdx = process.argv.indexOf('--add-related');
    const filePath = process.argv[flagIdx + 1];
    if (!filePath || filePath.startsWith('--')) {
      logError('--add-related requires a mapping file path as argument.');
      process.exit(1);
    }
    addRelated(filePath);
    return;
  }

  if (process.argv.includes('--backfill-cas')) {
    let from;
    let to;
    try {
      from = readDateOption('--from', '2026-06-15');
      to = readDateOption('--to', localIsoDate());
      if (from > to) throw new Error(`--from (${from}) must not be later than --to (${to})`);
    } catch (err) {
      logError(err.message);
      process.exitCode = 1;
      return;
    }

    try {
      await backfillCasJudgements({
        from,
        to,
        logEnabled: process.argv.includes('--log'),
      });
    } catch (err) {
      logFatal(`CAS backfill failed: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  // If a URL is passed as an argument, process only that sitemap or sitemap index.
  // The already-processed check is bypassed; settings are NOT updated.
  const targetUrl = process.argv.slice(2).find(a => a.startsWith('http'));
  if (targetUrl) {
    const logEnabled = process.argv.includes('--log');
    logInfo(`${timestamp()} ${chalk.bold('Targeted run:')} ${chalk.cyan(targetUrl)}`);
    const counters = { skippedCourt: 0, savedJudgements: 0, errorCount: 0 };
    const settings = loadSettings(); // read-only for targeted runs

    let sitemapUrls;
    if (targetUrl.includes('sitemap_index')) {
      logInfo(`${timestamp()} Detected sitemap index — fetching child sitemaps...`);
      try {
        sitemapUrls = await fetchSitemapUrls(targetUrl);
        logInfo(`${timestamp()} Found ${sitemapUrls.length} sitemaps`);
      } catch (err) {
        logFatal(`Cannot fetch sitemap index: ${err.message}`);
        process.exit(1);
      }
    } else {
      sitemapUrls = [targetUrl];
    }

    for (let i = 0; i < sitemapUrls.length; i++) {
      const sitemapUrl = sitemapUrls[i];
      logInfo(chalk.gray(`${timestamp()} [${i + 1}/${sitemapUrls.length}] ${sitemapUrl}`));
      await processSingleSitemapUrl(sitemapUrl, settings, counters, { markProcessed: false, log: logEnabled });
    }

    logSuccess(`✔ Done — saved: ${counters.savedJudgements}, skipped: ${counters.skippedCourt}, errors: ${counters.errorCount}`);
    flushAll();
    return;
  }

  const settings = loadSettings();
  const logEnabled = process.argv.includes('--log');

  // ─── --redo mode ──────────────────────────────────────────────────────────
  if (process.argv.includes('--redo')) {
    logInfo(`${timestamp()} ${chalk.bold('Redo mode:')} scanning data/ for already-processed ECLIs...`);
    const knownEclis = buildProcessedEcliSet();
    logInfo(`${timestamp()} Found ${knownEclis.size} ECLIs already saved in data/ — these will be skipped.`);

    let sitemapIndexUrls;
    try {
      sitemapIndexUrls = await fetchSitemapIndexUrls();
    } catch (err) {
      logFatal(`Cannot fetch robots.txt: ${err.message}`);
      process.exit(1);
    }

    const totalSitemapIndexes = sitemapIndexUrls.length;
    progress.configure(totalSitemapIndexes, totalSitemapIndexes, SITEMAP_CONCURRENCY);

    let processedCount = 0;
    let skippedCourt = 0;
    let savedJudgements = 0;
    let errorCount = 0;

    for (const sitemapIndexUrl of sitemapIndexUrls) {
      processedCount++;
      const dateStr = extractDateFromUrl(sitemapIndexUrl);
      logInfo(`\n${timestamp()} ${chalk.bold(`[${processedCount}/${totalSitemapIndexes}]`)} Processing sitemap index: ${chalk.cyan(dateStr)}`);

      let sitemapUrls;
      try {
        sitemapUrls = await fetchSitemapUrls(sitemapIndexUrl);
      } catch (err) {
        logError(`✖ Failed to fetch sitemap index ${sitemapIndexUrl}: ${err.message}`);
        errorCount++;
        progress.endIndex();
        continue;
      }

      logInfo(`${timestamp()}   Found ${sitemapUrls.length} sitemaps for ${dateStr}`);
      progress.beginIndex(sitemapUrls.length);

      const sem = new Semaphore(SITEMAP_CONCURRENCY);
      const serialQ = new SerialQueue();
      const sitemapPromises = [];

      for (let i = 0; i < sitemapUrls.length; i++) {
        const sitemapUrl = sitemapUrls[i];
        const sitemapIdx = i;

        const p = (async () => {
          await sem.acquire();
          logInfo(`${timestamp()}   [${sitemapIdx + 1}/${sitemapUrls.length}] Fetching: ${sitemapUrl}`);
          let result;
          const fetchStart = Date.now();
          try {
            result = await fetchSitemapResult(sitemapUrl, { knownEclis });
          } finally {
            sem.release();
          }
          const fetchMs = Date.now() - fetchStart;

          await serialQ.enqueue(() => {
            const count = { skippedCourt, savedJudgements, errorCount };
            // markProcessed: false — don't update settings.json during redo
            commitSitemapResult(result, sitemapUrl, settings, count, { markProcessed: false, log: logEnabled });
            skippedCourt = count.skippedCourt;
            savedJudgements = count.savedJudgements;
            errorCount = count.errorCount;
            progress.currentIndexDone++;
            progress.recordSitemapTime(fetchMs);
          });
        })();

        sitemapPromises.push(p);
      }

      await Promise.all(sitemapPromises);
      logSuccess(`✔ Completed sitemap index: ${dateStr}`);
      progress.endIndex();
    }

    progress.finish();
    console.log(chalk.bold.cyan('\n╔══════════════════════════════════════════╗'));
    console.log(chalk.bold.cyan('║          REDO CRAWL COMPLETE             ║'));
    console.log(chalk.bold.cyan('╚══════════════════════════════════════════╝'));
    logSuccess(`  Judgements saved:   ${savedJudgements}`);
    logInfo(`  Non-CASS skipped:   ${skippedCourt}`);
    if (errorCount > 0) logError(`  Errors:             ${errorCount}`);
    logInfo('');
    const summaryLine = savedJudgements === 0 && errorCount === 0
      ? 'Nothing new found.'
      : `Redo: ${savedJudgements} judgement(s) saved${errorCount > 0 ? `, ${errorCount} error(s)` : ''}.`;
    console.log(`SUMMARY: ${summaryLine}`);
    progress.showQuitPrompt();
    if (process.stdin && process.stdin.isTTY) {
      await new Promise(() => {});
    } else {
      flushAll();
    }
    return;
  }

  // Step 1: Fetch all sitemap index URLs from robots.txt
  let sitemapIndexUrls;
  try {
    sitemapIndexUrls = await fetchSitemapIndexUrls();
  } catch (err) {
    logFatal(`Cannot fetch robots.txt: ${err.message}`);
    process.exit(1);
  }

  const totalSitemapIndexes = sitemapIndexUrls.length;
  const pendingIndexCount = sitemapIndexUrls.filter(
    url => !settings.processedSitemapIndexes.includes(url)
  ).length;
  progress.configure(totalSitemapIndexes, pendingIndexCount, SITEMAP_CONCURRENCY);

  let processedCount = 0;
  let newSitemapIndexCount = 0;
  let skippedCourt = 0;
  let savedJudgements = 0;
  let errorCount = 0;

  // Step 2: Process each sitemap_index (most recent first)
  for (const sitemapIndexUrl of sitemapIndexUrls) {
    processedCount++;
    const dateStr = extractDateFromUrl(sitemapIndexUrl);

    // Check if already processed
    if (settings.processedSitemapIndexes.includes(sitemapIndexUrl)) {
      logInfo(chalk.gray(`${timestamp()} [${processedCount}/${totalSitemapIndexes}] Skipping (already processed): ${dateStr}`));
      continue;
    }

    logInfo(`\n${timestamp()} ${chalk.bold(`[${processedCount}/${totalSitemapIndexes}]`)} Processing sitemap index: ${chalk.cyan(dateStr)}`);
    logInfo(chalk.gray(`  URL: ${sitemapIndexUrl}`));
    newSitemapIndexCount++;

    // Step 3: Fetch the list of sitemaps within this index
    let sitemapUrls;
    try {
      sitemapUrls = await fetchSitemapUrls(sitemapIndexUrl);
    } catch (err) {
      logError(`✖ Failed to fetch sitemap index ${sitemapIndexUrl}: ${err.message}`);
      errorCount++;
      progress.endIndex();
      continue;
    }

    logInfo(`${timestamp()}   Found ${sitemapUrls.length} sitemaps for ${dateStr}`);
    progress.beginIndex(sitemapUrls.length);

    let indexFullyProcessed = true;

    // Step 4: Fetch up to SITEMAP_CONCURRENCY sitemaps in parallel while
    // serialising all disk writes through a queue to prevent file races.
    const sem = new Semaphore(SITEMAP_CONCURRENCY);
    const serialQ = new SerialQueue();
    const sitemapPromises = [];

    for (let i = 0; i < sitemapUrls.length; i++) {
      const sitemapUrl = sitemapUrls[i];
      const sitemapIdx = i;

      // Check if already processed
      if (settings.processedSitemaps.includes(sitemapUrl)) {
        progress.currentIndexDone++;
        continue;
      }

      const p = (async () => {
        // Acquire a slot — blocks until fewer than SITEMAP_CONCURRENCY fetches
        // are in-flight.
        await sem.acquire();
        logInfo(`${timestamp()}   [${sitemapIdx + 1}/${sitemapUrls.length}] Fetching: ${sitemapUrl}`);
        let result;
        const fetchStart = Date.now();
        try {
          result = await fetchSitemapResult(sitemapUrl);
        } finally {
          sem.release();
        }
        const fetchMs = Date.now() - fetchStart;

        // Commits are serialised so concurrent fetches never race on disk.
        await serialQ.enqueue(() => {
          const count = { skippedCourt, savedJudgements, errorCount };
          const ok = commitSitemapResult(result, sitemapUrl, settings, count, { log: logEnabled });
          skippedCourt = count.skippedCourt;
          savedJudgements = count.savedJudgements;
          errorCount = count.errorCount;
          if (!ok) indexFullyProcessed = false;
          progress.currentIndexDone++;
          progress.recordSitemapTime(fetchMs);
        });
      })();

      sitemapPromises.push(p);
    }

    // Wait for all sitemaps in this index to complete.
    await Promise.all(sitemapPromises);

    // Mark sitemap index as processed (only if all sitemaps succeeded)
    if (indexFullyProcessed) {
      settings.processedSitemapIndexes.push(sitemapIndexUrl);
      // Remove individual sitemap URLs for this index — they are now redundant
      // because the index-level entry already covers them on future runs.
      const sitemapSet = new Set(sitemapUrls);
      settings.processedSitemaps = settings.processedSitemaps.filter(
        url => !sitemapSet.has(url)
      );
      saveSettings(settings);
      logSuccess(`✔ Completed sitemap index: ${dateStr}`);
    } else {
      logWarn(`⚠ Sitemap index ${dateStr} partially processed (some errors occurred)`);
    }
    progress.endIndex();
  }
  // Permanently deactivate the progress bar so that logInfo() in the summary
  // block no longer redraws it to stderr (which would mask the quit prompt).
  progress.finish();

  // Final summary
  console.log(chalk.bold.cyan('\n╔══════════════════════════════════════════╗'));
  console.log(chalk.bold.cyan('║              CRAWL COMPLETE              ║'));
  console.log(chalk.bold.cyan('╚══════════════════════════════════════════╝'));
  logInfo(`  Total sitemap indexes:  ${totalSitemapIndexes}`);
  logSuccess(`  Judgements saved:       ${savedJudgements}`);
  logInfo(`  Non-CASS skipped:       ${skippedCourt}`);
  if (errorCount > 0) {
    logError(`  Errors:                 ${errorCount}`);
  }
  logInfo('');

  // Machine-readable summary line parsed by scheduled_run.sh for ntfy notification
  const summaryLine = savedJudgements === 0 && errorCount === 0
    ? 'Nothing new found.'
    : `${newSitemapIndexCount} index(es) processed, ${savedJudgements} judgement(s) saved${errorCount > 0 ? `, ${errorCount} error(s)` : ''}.`;
  console.log(`SUMMARY: ${summaryLine}`);

  if (errorCount > 0) process.exitCode = 1;

  // Always show the quit prompt; if we have an interactive terminal,
  // we wait until 'q' or Ctrl+C is pressed (which is handled by setupQuitListener).
  progress.showQuitPrompt();
  if (process.stdin && process.stdin.isTTY) {
    // Keep the event loop alive until the user presses q.
    await new Promise(() => {});
  } else {
    flushAll();
  }
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

setupQuitListener();

main().catch(err => {
  logFatal(`Unexpected error: ${err.message}`);
  console.error(err.stack);
  process.exit(1);
});
