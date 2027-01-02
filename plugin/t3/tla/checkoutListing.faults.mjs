const fault = (name, find, replace, breaks) => ({ name, file: '../src/core/listingEvidence.ts', find, replace, breaks });
export default [
  fault('an ignored folder counts as the listed file', 'entry.isFile() || entry.isSymbolicLink()',
    'entry.isFile() || entry.isSymbolicLink() || entry.isDirectory()', 'aListedPathStillNamesAFileOrLink'),
  fault('stamps match by count alone', ' && kept.every((stamp, at) => stamp === seen[at])', '', 'noTransientRuleInCache'),
  fault('info/exclude exists only while Git reads the checkout', ' && sameStamps(before, seen.slice(0, before.length))', '',
    'noTransientRuleInCache'),
  fault('the outside stamp is ignored on a cache hit', "!sameStamps(kept.rules, seen.rules) ? 'list-again' as const : ", '',
    'theOutsideRuleMatchesTheAnswer'),
  fault('a changed folder counts as unchanged', "sameStamps(kept.stamps, seen.folders) ? 'holds' as const : 'mend' as const", "'holds' as const",
    'aListedPathStillNamesAFileOrLink'),
  fault('a stable listing is discarded', '!foldersChanged && ', 'foldersChanged && ', 'stableReadsAreReusable'),
];
