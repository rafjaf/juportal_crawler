import fs from 'node:fs';
import path from 'node:path';
import { NO_LEGAL_BASIS_FILE } from '../src/constants.js';
import { buildProcessedEcliSet } from '../src/storage.js';
import { reviewPage, retryDelay } from '../src/review.js';
import { sleep } from '../src/utils.js';

const [size = '10', cache] = process.argv.slice(2);
if (!/^[1-9]\d*$/.test(size)) throw new Error('Expected a positive batch size');
const dir = path.join(path.dirname(NO_LEGAL_BASIS_FILE), 'review');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'progress.json');
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { pages: {} };
const known = buildProcessedEcliSet();
const queue = JSON.parse(fs.readFileSync(NO_LEGAL_BASIS_FILE, 'utf8'))
  .filter(j => !known.has(j.ecli) && /^ECLI:BE:CASS:\d{4}:ARR\.[\w.-]+$/.test(j.ecli))
  .sort((a, b) => b.sitemap.localeCompare(a.sitemap));

function write(name, text) {
  const target = path.join(dir, name);
  fs.writeFileSync(target + '.tmp', text);
  fs.renameSync(target + '.tmp', target);
}
function checkpoint() {
  write('progress.json', JSON.stringify(state, null, 2));
}
function url(ecli) {
  return 'https://juportal.just.fgov.be/content/ViewDecision.php?id=' + ecli;
}

let checked = 0;
for (const { ecli } of queue) {
  if (checked >= Number(size)) break;
  if (state.pages[ecli]) continue;
  let html;
  if (cache) {
    const local = path.join(cache, ecli + '.html');
    if (!fs.existsSync(local)) continue;
    html = fs.readFileSync(local, 'utf8');
  } else {
    if (Date.now() < state.retryAfter) {
      console.warn('Cooling down until', new Date(state.retryAfter).toISOString());
      break;
    }
    if (checked) await sleep(5000);
    try {
      const response = await fetch(url(ecli), { signal: AbortSignal.timeout(30000) });
      if (!response.ok) {
        state.retryAfter = Date.now() + retryDelay(response.headers.get('retry-after'));
        throw new Error('HTTP ' + response.status);
      }
      html = await response.text();
    } catch (error) {
      state.retryAfter = Math.max(state.retryAfter || 0, Date.now() + 60000);
      checkpoint();
      console.warn('Batch paused at', ecli, error.message);
      break;
    }
  }
  try {
    state.pages[ecli] = reviewPage(html, ecli);
  } catch (error) {
    console.warn('Page not marked complete', ecli, error.message);
    if (cache) continue;
    state.retryAfter = Date.now() + 60000;
    checkpoint();
    break;
  }
  checked++;
  checkpoint();
}

for (const status of ['text', 'structured']) {
  const title = status === 'text' ? 'Citations in judgment text' : 'Legal bases found in fiches';
  const lines = ['# ' + title, '', 'For manual review only. A citation may come from a party’s argument. Open the judgment to check the court’s reasoning.', ''];
  let count = 0;
  for (const { ecli, date, roleNumber } of queue) {
    const page = state.pages[ecli];
    if (page?.status !== status) continue;
    count++;
    lines.push('## ' + date + ' · ' + (roleNumber || ecli), '', '[' + ecli + '](' + url(ecli) + ')', '');
    for (const text of page.citations) lines.push('- ' + text.replace(/[<>]/g, ''));
    lines.push('');
  }
  console.log(title, count);
  write(status + '.md', lines.join('\n'));
}
console.log('Checked', checked, 'pages this run. Remaining', queue.filter(j => !state.pages[j.ecli]).length);
