const evidence = '../src/core/listingEvidence.mjs';
export default [
  {
    name: 'an ignored folder counts as the listed file',
    file: evidence,
    find: 'entry.isFile() || entry.isSymbolicLink()',
    replace: 'entry.isFile() || entry.isSymbolicLink() || entry.isDirectory()',
    breaks: 'aListedPathStillNamesAFileOrLink',
  },
  {
    name: 'stamps match by count alone',
    file: evidence,
    find: ' && kept.every((stamp, at) => stamp === seen[at])',
    replace: '',
    breaks: 'noTransientRuleInCache',
  },
  {
    name: 'info/exclude exists only while Git reads the checkout',
    file: 'checkoutListing.tla.ts',
    find: ' && sameStamps(before.rules, rules())',
    replace: '',
    breaks: 'noTransientRuleInCache',
  },
  {
    name: 'the outside stamp is ignored on a cache hit',
    file: 'checkoutListing.tla.ts',
    find: ' && sameStamps(kept.stamp.rules, rules())',
    replace: '',
    breaks: 'theOutsideRuleMatchesTheAnswer',
  },
  {
    name: 'a stable listing is discarded',
    file: 'checkoutListing.tla.ts',
    find: 'kept = { names: pending, stamp: stamp() };',
    replace: 'kept = null;',
    breaks: 'stableReadsAreReusable',
  },
];
