import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, MISSING_ELI_FILE } from '../src/constants.js';
import { mergeJudgement } from '../src/data.js';
import { classifyRollNumber } from '../src/roll_number.js';
import { verifiedBasis } from '../src/verified_bases.js';
import { eliToFilename } from '../src/utils.js';

// Offline, additive recovery. Keep the original queue as evidence. Refuse
// to overwrite an unreadable file or change any existing article/ECLI.
const apply = process.argv.includes('--apply');
const sources = JSON.parse(fs.readFileSync(MISSING_ELI_FILE, 'utf8'));
const plans = new Map();
const eclis = new Set();
for (const [key, item] of Object.entries(sources)) {
  if (item.eli || item.article != null) continue;
  for (const element of item.elements) {
    const { ecli, court, date, roleNumber, sitemap, abstractFR, abstractNL } = element;
    if (court !== 'CASS' || !/^ECLI:BE:CASS:\d{4}:ARR\./.test(ecli) ||
        !date || !sitemap?.length || ![abstractFR, abstractNL].flat().some(Boolean)) continue;
    const base = verifiedBasis(key, element);
    if (!base) continue;
    const file = path.join(DATA_DIR, eliToFilename(base.eli));
    if (!plans.has(file)) {
      const original = JSON.parse(fs.readFileSync(file, 'utf8'));
      plans.set(file, { original, data: structuredClone(original), count: 0 });
    }
    const { article } = base;
    const plan = plans.get(file);
    if (plan.original[article]?.[ecli]) continue;
    if (!plan.data[article]?.[ecli]) plan.count++;
    const judgement = {
      ecli, court, judgementDate: date, roleNumber, ...classifyRollNumber(roleNumber),
      judgementUrls: element.judgementUrls?.length ? element.judgementUrls :
        ['https://juportal.just.fgov.be/content/ViewDecision.php?id=' + ecli],
    };
    mergeJudgement(plan.data, article, judgement, element, sitemap);
    eclis.add(ecli);
  }
}

for (const [file, { count, data }] of plans) {
  console.log(path.basename(file), count);
  if (!apply || !count) continue;
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
  fs.renameSync(temp, file);
}
console.log(apply ? 'Recovered' : 'Would recover', eclis.size, 'distinct ECLIs');
