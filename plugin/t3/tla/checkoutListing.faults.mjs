export default [
  {
    name: 'an ignored folder counts as the listed file',
    file: 'checkoutListing.tla.ts',
    find: 'const present = fileOrLink();',
    replace: "const present = entry !== 'missing';",
    breaks: 'aListedPathStillNamesAFileOrLink',
  },
  {
    name: 'info/exclude exists only while Git reads the checkout',
    file: 'checkoutListing.tla.ts',
    find: ' && before.info === info',
    replace: '',
    breaks: 'noTransientRuleInCache',
  },
  {
    name: 'the outside stamp is ignored on a cache hit',
    file: 'checkoutListing.tla.ts',
    find: ' && kept.stamp.exclude === exclude && kept.stamp.info === info',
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
