import assert from 'node:assert/strict';
import test from 'node:test';
import { basisArticles, matchesBasis } from '../src/basis.js';
import { parseSitemapXmlContent } from '../src/sitemap.js';
import { parseJudgementHtml } from '../src/judgement.js';
import { fetchSitemapResult, commitSitemapResult } from '../src/processor.js';
import { mergeJudgement } from '../src/data.js';
import { applicableConstitution, verifiedBasis } from '../src/verified_bases.js';
import { reviewPage, retryDelay } from '../src/review.js';

const ecli = 'ECLI:BE:CASS:2024:ARR.20240927.1N.7';
const old = 'https://www.ejustice.just.fgov.be/eli/loi/1804/03/21/1804032150/justel';
const book8 = 'https://www.ejustice.just.fgov.be/eli/loi/2019/04/13/2019A12168/justel';
const penal = 'https://www.ejustice.just.fgov.be/eli/loi/1867/06/08/1867060850/justel';
const ref = (text, type = 'OTHER') => `<ecli:reference type="${type}" lang="fr">${text}</ecli:reference>`;
const sitemap = refs => `<urlset xmlns:ecli="urn:test"><url><ecli:document><ecli:metadata>
  <ecli:isVersionOf value="${ecli}"><ecli:court>CASS</ecli:court></ecli:isVersionOf>
  <ecli:date>2024-09-27</ecli:date><ecli:identifier type="summarised">https://example.org/html</ecli:identifier>
  ${refs}</ecli:metadata></ecli:document></url></urlset>`;
const fiche = text => `<fieldset><legend>Fiche</legend><div>Résumé</div><table><tr>
  <td><p>Bases légales :</p></td><td><p class="description-notice-table">${text}</p></td>
  </tr></table></fieldset>`;

test('bare ampersands in roll numbers are repaired locally and invalid pages fail', async () => {
  const xml = sitemap(ref('Rolnummer 25/1081/A & 25/1183/A'));
  assert.equal((await parseSitemapXmlContent(xml)).roleNumber, '25/1081/A & 25/1183/A');
  await assert.rejects(parseSitemapXmlContent(sitemap(ref('Loi & texte'))));
  await assert.rejects(parseSitemapXmlContent('<html/>'));
});

test('both parsers retain legacy suffixes and never use the final counter as article', async () => {
  const raw = 'Code pénal - 08-06-1867 - 391BIS,L4 - 01';
  const j = await parseSitemapXmlContent(sitemap(ref(raw) + ref(penal, 'ELI')));
  assert.deepEqual(j.legalBases.map(b => b.article), ['391bis']);
  const html = fiche(raw + ` <a href="${penal}">Lien ELI No pub 1867060850</a>`);
  assert.equal(parseJudgementHtml(html).fiches[0].legalBases[0].article, '391bis');
  assert.deepEqual(basisArticles('Loi - 08-06-1867 - 30', true), ['general']);
  assert.deepEqual(basisArticles('Loi - 08-06-1867 - 30', false), ['30']);
  assert.deepEqual(basisArticles('Loi - 08-06-1867 - Bijlage 3 - 30', true), []);
});

test('keeps lists, old ranges, descending numbers and hyphenated articles distinct from qualifications', () => {
  for (const [part, expected] of [
    ['Art. 3, 4 et 26 - 01', ['3','4','26']], ['Art. 20 en 10', ['20','10']],
    ['Art. 7, al. 1er et 2', ['7']], ['Art. 577-12 - 30', ['577-12']],
    ['Art. 577-12', ['577-12']], ['10-11', ['10','11']],
  ]) assert.deepEqual(basisArticles('Code - 01-02-1900 - ' + part, false), expected);
});

test('conflicting Civil Code references retain the sound volume and flag the other', async () => {
  const wrong = 'Code civil - Livre 8: La preuve - 13-04-2019 - Aaaaaaaaaaaart. 2244 - 29';
  const right = 'oud Burgerlijk Wetboek - 21-03-1804 - Art. 2244 - 30';
  const j = await parseSitemapXmlContent(sitemap(ref(wrong) + ref(book8, 'ELI') + ref(right) + ref(old, 'ELI')));
  assert.deepEqual(j.unextractable, [wrong]);
  assert.deepEqual(j.legalBases.map(b => b.article), ['2244']);
  assert.match(j.legalBases[0].eli, /1804032155/);
  assert.deepEqual(j.legalBasesWithoutEli, []);
  assert.deepEqual(basisArticles(wrong, true), ['2244']);
});

test('non-Justel URLs do not swallow pending references and other acts cannot supply the link', async () => {
  const j = await parseSitemapXmlContent(sitemap(ref('Loi - 10-10-1967 - Art. 7') + ref('https://example.org/')));
  const missing = j.legalBasesWithoutEli[0];
  assert.equal(missing.article, '7');
  assert.equal(matchesBasis(missing, { article: '7', legalBasisFR: 'Autre loi - 10-10-1967 - Art. 7' }), false);
  assert.equal(matchesBasis(missing, { article: '7', legalBasisFR: 'Loi - 10-10-1967 - Art. 7' }), true);
});

test('unlinked bases survive a multi-abstract HTML fallback and zero writes do not count as saves', async t => {
  const xml = sitemap('<ecli:abstract lang="fr">A</ecli:abstract><ecli:abstract lang="fr">B</ecli:abstract>' +
    ref('Directive test - 01-02-2003 - Art. 4'));
  t.mock.method(globalThis, 'fetch', async url => new Response(url.endsWith('/html') ? '<html/>' : xml));
  const result = await fetchSitemapResult('https://example.org/xml');
  assert.equal(result.abstractToBasesMap[0].missingEliBases[0].article, '4');
  const counters = { savedJudgements: 0 };
  // Actual queue writes are deferred. No flush in this isolated test process.
  commitSitemapResult(result, 'https://example.org/xml', {}, counters, { markProcessed: false });
  assert.equal(counters.savedJudgements, 0);
});

test('only the cited constitutional version effective on the judgement date is eligible', () => {
  const key = 'Grondwet 1831 - 97';
  const row = { article: '97', date: '1994-02-26', legalBasisNL: key };
  const b = verifiedBasis(key, row);
  assert.match(b.eli, /1831020701/);
  assert.equal(applicableConstitution(b.eli, '1994-02-27'), false);
  assert.equal(verifiedBasis(key, { ...row, date: '1994-02-27' }), null);
  const later = 'Constitution 1994 - 149';
  const other = { date: '1994-02-27', article: '149', legalBasisFR: later };
  assert.match(verifiedBasis(later, other).eli, /1994021048/);
  assert.equal(verifiedBasis(later, { ...other, date: '1994-02-26' }), null);
  assert.equal(verifiedBasis(key, { ...row, article: '149' }), null);
});

test('recovery requires matching raw text and explicit evidence for generic titles', () => {
  const key = 'Lois coordonnées - 30-04-1962';
  const row = { article: '48', legalBasisFR: key + ' - 48' };
  assert.equal(verifiedBasis(key, row), null);
  assert.match(verifiedBasis(key, { ...row, abstractFR: 'Lois sur la milice' }).eli, /1962043050/);
  const law = 'Code pénal - 08-06-1867';
  assert.deepEqual(verifiedBasis(law, { article: '01', legalBasisFR: law + ' - 490BIS - 01' }),
    { article: '490bis', eli: penal });
  assert.equal(verifiedBasis(law, row), null);
});

test('recovery merges language variants without replacing existing abstracts or sources', () => {
  const data = {};
  const j = { ecli, court: 'CASS', judgementDate: '2024-09-27' };
  mergeJudgement(data, '10', j, { abstractFR: 'A' }, ['a']);
  mergeJudgement(data, '10', j, { abstractNL: 'B' }, ['a', 'b']);
  assert.deepEqual(data['10'][ecli].abstractFR, ['A']);
  assert.deepEqual(data['10'][ecli].abstractNL, ['B']);
  assert.deepEqual(data['10'][ecli].sitemap, ['a', 'b']);
});

test('manual review isolates full-text citations, detects fiches and rejects redirect pages', () => {
  const html = `<title>${ecli}</title><fieldset><legend>Tekst van de beslissing</legend>
     artikel 149 Grondwet<br>article 5 du Code judiciaire</fieldset>`;
  assert.deepEqual(reviewPage(html, ecli), { status: 'text', citations: ['artikel 149 Grondwet', 'article 5 du Code judiciaire'] });
  assert.equal(reviewPage(html + fiche('Grondwet 1831 - 97'), ecli).status, 'structured');
  assert.throws(() => reviewPage('<title>Search</title>', ecli));
  assert.equal(retryDelay('120'), 120000);
  assert.equal(retryDelay(null), 60000);
});

test('recovers the missing procedural range and routes company articles by volume', () => {
  const match = (key, article, raw = key) => verifiedBasis(key, { article, legalBasisFR: raw });
  assert.match(match("Code d'instruction criminelle - 411", '411').eli, /1808121050/);
  const title = 'Code de Commerce - 30-11-1935';
  assert.match(match(title, '184', title + ' - 184').eli, /1935113052/);
  assert.match(match(title, '63', title + ' - 63').eli, /1935113051/);
  assert.equal(match(title, '465', title + ' - 465'), null);
});

test('generic dated laws require corroboration of both the article and the act', () => {
  const key = 'Loi - 17-02-1994';
  const row = { date: '2006-11-22', article: '59', legalBasisFR: key + ' - Art. 59' };
  assert.equal(verifiedBasis(key, { ...row, abstractFR: 'Article 59 du code. Article 10 de la Constitution.' }), null);
  assert.match(verifiedBasis(key, { ...row, abstractFR: 'Article 59 de la Constitution.' }).eli, /1994021048/);
});

test('checks real abstracts for HTML-only links while deferring placeholders', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async url => new Response(
    url.endsWith('/html') ? fiche(`Code pénal - 08-06-1867 - Art. 7 - 01 <a href="${penal}">Lien ELI</a>`)
      : sitemap(`<ecli:abstract lang="fr">${url.endsWith('empty') ? 'Pas encore disponible' : 'Résumé'}</ecli:abstract>`)));
  const result = await fetchSitemapResult('https://example.org/xml');
  assert.equal(result.abstractToBasesMap[0].legalBases[0].article, '7');
  assert.equal((await fetchSitemapResult('https://example.org/empty')).type, 'no-bases');
  assert.equal(mock.mock.callCount(), 3);
});

test('one Judicial Code link can refer to articles in separate volumes', async () => {
  const first = 'https://www.ejustice.just.fgov.be/eli/loi/1967/10/10/1967101052/justel';
  const j = await parseSitemapXmlContent(sitemap(
    ref('Code Judiciaire - 10-10-1967 - Aaaaaaart. 11, al. 1er, et 962, al. 1er - 01') + ref(first, 'ELI')));
  assert.equal(j.legalBases[0].eli, first);
  assert.match(j.legalBases[1].eli, /1967101055/);
});
