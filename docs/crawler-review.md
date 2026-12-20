# Juportal crawler review, 20 December 2026

The crawler reads publication-date XML sitemaps advertised by robots.txt and uses HTML fiches to align abstracts with legal bases. A judgment can appear in more than one sitemap and in more than one language. Counts below distinguish an ECLI from an act/article/ECLI combination.

## Findings

- Before recovery, 35,771 distinct ECLIs appeared in 2,463 data files. After recovery there were 37,630. The 4,372 added article links cover 3,523 judgments, including 1,859 previously absent and 1,664 with partial coverage. Existing records were compared with the pre-recovery Git version and left unchanged.
- The 38,556 JSON log entries run from 27 February to 1 March 2026. The last entry concerns a 1964 judgment, ARR.19640903.3, which is already under article 6 of the 30 April 1951 act. ARR.19640907.6 in the preceding entries was missing and has been recovered under article 51 of the 1962 militia laws. All ECLIs with a resolved link in that log were already present somewhere in the dataset. This does not establish that every article was present. The scheduled job does not use `--log`.
- From 1 to 18 December, 14 scheduled runs logged the same failure. Ten still printed “Nothing new found.” The [12 November sitemap](https://juportal.just.fgov.be/JUPORTAsitemap/2026/11/12/sitemap_1.xml) contains an unescaped ampersand in a roll number. The affected court is ARGNT, outside the CASS scope. There were 26 occurrences in the full scheduled log. Three previously empty indexes were still empty when checked.
- The same December runs logged 114 no-basis skips for 113 ECLIs, all with zero XML abstracts. Of 7,663 ECLIs in `no_legal_basis.json`, 207 were already present elsewhere and 7,456 remained outside the data. A targeted live check across December sitemap URLs and earlier skips with apparent abstracts found 91 matching December entries with no abstract and no act reference. Many earlier “abstracts” were availability placeholders. Some historic URLs now return a search page or a different ECLI. Never associate a cached error with a judgment by URL alone.
- `errors.json` contains 883 rows under 748 URLs. The updated article parser can extract a non-general article from 415 rows offline. Those are parsing results only. Many lack a reliable association with an ECLI, abstract or act and some are duplicates. For example, the misspelled citation to article 172 in the [30 June sitemap](https://juportal.just.fgov.be/JUPORTAsitemap/2026/06/30/sitemap_2.xml) already had a correctly spelled counterpart.
- `missing_eli.json` has 6,395 keys, including 4,127 with assigned links and no pending elements. The remaining 14,152 elements cover 6,766 ECLIs. The number entirely absent from the dataset fell from 2,724 to 865. The source queues are preserved for audit and can overlap with recovered data. Ambiguous generic titles such as the coordinated laws of 20 July 1955 or 28 September 1931 were left unresolved.

## Recovery evidence

| Verified destination | Added article links | Selection |
|---|---:|---|
| [1831 Constitution](https://refli.be/fr/lex/1831020701) | 1,969 | Explicit version and article in the source row before 27 February 1994 |
| [1994 Constitution](https://refli.be/fr/lex/1994021048) | 30 | Date in force and the abstract explicitly names the article and Constitution for a generic law reference |
| [Old Civil Code](https://refli.be/fr/lex/1804032155) | 1 | Article 2244 in the Dutch reference of the [8 December sitemap](https://juportal.just.fgov.be/JUPORTAsitemap/2026/12/08/sitemap_2.xml) |
| [Code of Criminal Procedure](https://refli.be/fr/lex/1808121050) | 337 | Articles 407–416 omitted from the configured range |
| [Commerce, bankruptcies](https://refli.be/fr/lex/1851041850) | 167 | Explicit title, 18 April 1851 and article |
| [Penal Code](https://refli.be/fr/lex/1867060850) | 37 | Reparsed suffixes such as 391BIS before the publication counter |
| [Companies, first part](https://refli.be/fr/lex/1935113051) and [second part](https://refli.be/fr/lex/1935113052) | 107 | Commerce references dated 30 November 1935, split at article 165 |
| [Militia laws](https://refli.be/fr/lex/1962043050) | 546 | Coordinated laws of 30 April 1962 with supporting military terminology |
| [Income Tax Code](https://refli.be/fr/lex/1964022650) | 1,129 | Named code and exact date, distinct from the coordinating decree |
| [Customs and excise](https://refli.be/fr/lex/1977071850) | 49 | Coordinated laws of 18 July 1977 with supporting customs or excise terminology |

The coordinated Constitution was published on 17 February 1994 and took effect on 27 February. The recovery does not translate later numbering into earlier numbering. One 1994 reference to article 97 about judicial reasons was held back because the coordinated text concerns ministers there. The rule applies to additions. Existing links were not audited for retroactive removal.

The December 8 record has contradictory Civil Code links. The French XML cites [Book 8](https://refli.be/fr/lex/2019A12168) with article 2244, outside its range. The Dutch XML cites the old Civil Code but points to the first volume. The correct volume was added from the original XML. The two existing conflicting entries for ARR.20240927.1N.7 remain for separate review.

## Operation and limits

- `node scripts/recover-bases.js` previews additions using the local missing-ELI evidence. Add `--apply` to write. It skips existing article/ECLI pairs, requires an abstract and source sitemap, and merges language variants. The single December Civil Code correction was made separately from the live XML. A repeat preview returned zero additions.
- `node scripts/review-no-basis.js 10` checks up to ten outstanding judgments, newest sitemap first. It waits five seconds between requests, stops on a failed request or unexpected page, and records a cooldown of at least a minute, respecting longer Retry-After headers. Rerun manually to continue. Progress and the two Markdown reports live in the ignored `review/` directory. Only the default judgment page is checked. Missing text, alternate languages, PDFs and later metadata updates can require further review.
- The initial 12 pages yielded 63 candidate snippets. These can be a party’s argument, a quotation or a procedural reference. No inferred text-only link was exported. Timeouts interrupted the live sample. Remaining pages were deferred. The review tool is independent of the scheduled job.
- When XML has a substantive abstract but no bases, the crawler checks the HTML fiche. Pages without abstracts or with placeholders go to the manual queue if there is no reference to inspect. The scheduled crawler now flags errors even on runs with zero saves. Unresolved-only records no longer count as saved. Missing XML references survive the multi-abstract fallback. Where fiches are present, unmatched references stay visible in the error queue. Existing fallback behavior can still join abstracts when a multi-fiche page is unavailable. The redo option still skips an entire ECLI if any data exists for it.
- ELI verification used the recorded reference, backed by the act identities and ranges above. Individual judgments have not been independently reviewed for legal relevance. Legacy misclassifications, inaccurate source metadata and omissions can remain.
