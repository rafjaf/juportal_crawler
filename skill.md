---
name: find-juportal-judgments
description: Find Belgian Court of Cassation judgments relevant to a specific legal provision using the public rafjaf/juportal_crawler GitHub data. Use for French or Dutch article citations, Justel links, and research involving earlier or renumbered provisions.
---

# Find judgments by legal provision

Search the [published data](https://github.com/rafjaf/juportal_crawler/tree/main/data) for Belgian Court of Cassation abstracts. Treat each match as a research lead. Check the judgment itself before attributing a holding to the Court.

## Identify the provision

1. Establish the jurisdiction, act or code, version, article and any paragraph, point or legal issue. If the citation could identify different acts or versions, ask a focused question. Preserve any date or language limits.
2. Resolve the act through the user's link or [Justel](https://www.ejustice.just.fgov.be/cgi_loi/loi.pl). Confirm the title, date, identifier and part containing the article. A code can span several files, including several with the same date. A date alone cannot identify the act.
3. Use a string for the article key. Drop `Art.`, spaces around the number and subdivision qualifiers. Search `Art. 8.4, al. 2` under `"8.4"` and check the second paragraph in the text. Keep meaningful punctuation, prefixes and suffixes such as `"555/16"`, `"577-2"`, `"XX.194"`, `"3:1"` and `"391bis"`. Try `"1"` for `1er`. Inspect actual keys for capitalization and legacy spellings. Never match article 14 by substring inside 149.

## Locate the published JSON

Use the public repository `rafjaf/juportal_crawler` on `main`. For reproducibility, take the top-level `sha` from the [latest commit](https://api.github.com/repos/rafjaf/juportal_crawler/commits/main) and use it as `REF` throughout the search. If only branch access is available, use `main` and give the retrieval date. The crawler, its local logs and its settings are unnecessary.

- **ELI.** Take the Justel path without the leading slash, query or fragment. Normalize the Dutch document type to French, replace slashes with underscores and append `.json`. Keep the identifier's case and the final `justel`. For example, `/eli/wet/2019/04/13/2019A12168/justel` becomes `data/eli_loi_2019_04_13_2019A12168_justel.json`. Other common pairs are `grondwet → constitution`, `besluit → arrete` and `decreet → decret`.
- **Older Justel links.** For `cgi_loi` or `cgi_wet`, try `data/cgi_loi_<table_name>_<cn>.json`. Normalize `wet` to `loi` and default the table to `loi`. If `cn` is absent, check `numac` then `numac_search`. A dossier number and publication identifier can differ. Check both file families when they identify the same act.
- **Uncertain filename.** Read the [recursive Git tree](https://api.github.com/repos/rafjaf/juportal_crawler/git/trees/main?recursive=1), replacing `main` with the selected commit if pinned. Filter `tree[].path` to `data/*.json` by identifier or date. If `truncated` is true, fetch the `data` subtree separately. A [directory listing can omit files](https://docs.github.com/en/rest/repos/contents#get-repository-content). Verify candidate files against Justel before combining them.

Read complete files from `https://raw.githubusercontent.com/rafjaf/juportal_crawler/REF/data/FILENAME` or a GitHub file tool. Parse JSON programmatically. A partial preview, HTTP error or failed parse leaves the search incomplete.

## Retrieve direct and historical candidates

The structure is `document[article][ECLI] → record`. The top-level `related` array holds mappings. The `general` bucket contains act-level references. Search it separately for the article and issue in French and Dutch when direct hits are sparse.

For example, to research article 8.4 of Civil Code Book 8, run the following in a temporary directory with curl and jq. Substitute a commit SHA for `main` when available.

```sh
ref=main
base="https://raw.githubusercontent.com/rafjaf/juportal_crawler/$ref/data"
article='8.4'
curl -fsSL "$base/eli_loi_2019_04_13_2019A12168_justel.json" -o book8.json &&
jq --arg a "$article" '{
  direct: ((.[$a] // {}) | to_entries | map({ecli: .key, date: .value.date, roll: .value.roleNumber})),
  sources: [.related[]? | {act: .from, eli: .fromELI, articles: (.articles[$a] // [])}]
}' book8.json
```

Read the complete records for the candidates. For example, `jq '.["8.4"]["ECLI:BE:CASS:2025:ARR.20250228.1N.4"]' book8.json` retrieves one bilingual abstract. Inspect every `related` entry even if there is no direct key. For 8.4 the published mappings include old Civil Code articles 1315, 1924, 1983 and 2045 across three files.

1. Each mapping runs **from the requested article to source articles** through `entry.articles[article]`. Convert `entry.fromELI` to a filename, fetch it once and retrieve each listed source article. Record the original act and article beside each candidate.
2. A source record's `relatedArticle` overrides the general mapping for that record. Normalize a string to a one-item list. When present, include the record as a mapped hit only if the list contains the target article. Also scan the source files referenced by the target for overrides pointing to the requested article even when the general table has no entry for it. For example, a judgment under old article 1382 may be classified under 6.18 instead of the default 6.5. Verify the destination code since the override carries only article numbers.
3. Keep direct hits independent of these overrides. Treat mappings as editorial leads. Check the earlier wording, effective dates and the precise issue before relying on an older decision. Never describe a predecessor case as applying a later provision solely because of a mapping.

For example, after downloading the old Civil Code file ending in `1804032153_justel.json` as `old.json`, this query finds candidates for 8.4 in that volume. Change `mapped` for each source file. Use `[]` when only checking overrides.

```sh
jq --arg target '8.4' --argjson mapped '["1315"]' '
  to_entries[] | select(.value | type == "object") | .key as $old
  | .value | to_entries[] | select(.key | startswith("ECLI:"))
  | select(if (.value | has("relatedArticle"))
           then ([.value.relatedArticle] | flatten | index($target)) != null
           else ($mapped | index($old)) != null end)
  | {sourceArticle: $old, ecli: .key, date: .value.date}
' old.json
```

## Assess and report relevance

- Read all available `abstractFR` and `abstractNL` entries. Accept arrays, older scalar strings and nulls. Ignore translation placeholders. Search synonyms in both languages and retain the passages addressing the requested subdivision or issue. A judgment can have several abstracts and concern several provisions.
- Merge by full ECLI across files, languages and articles. Preserve distinct abstracts, sources and reasons for inclusion. Use `date` for the judgment date and `roleNumber` for the docket when available. `sitemap` identifies publication metadata. Its date can differ from the judgment date.
- Open a matching `judgementUrls` link. If absent, try `https://juportal.just.fgov.be/content/ViewDecision.php?id=ECLI` with the full ECLI substituted. Check the displayed ECLI. Distinguish the Court's reasoning from the parties' submissions and the advocate general's opinion. If access fails, label the result **abstract only** and link to the [repository](https://github.com/rafjaf/juportal_crawler) file at the searched revision. Never invent a passage, paragraph number or quotation.
- Answer in the user's language. Lead with the strongest direct matches, then separate historical or indirect leads. Give the date, docket if known, linked ECLI, provision actually considered, one sentence explaining relevance and the verification level. Cite the searched files using `https://github.com/rafjaf/juportal_crawler/blob/REF/data/FILENAME`. State any selection limit and distinguish the number of unique judgments from the number of matches.
- If nothing qualifies, identify the files, keys and variants checked and any access gaps. Say that no relevant judgment was found in the searched data. Coverage is incomplete and indexing errors occur. A negative result cannot establish that no case law exists.
