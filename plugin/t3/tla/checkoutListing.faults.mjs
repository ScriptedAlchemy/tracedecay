export default [
  {
    name: 'an ignored folder counts as the listed file',
    file: 'checkoutListing.tla.ts',
    find: 'const present = fileOrLink();',
    replace: "const present = entry !== 'missing';",
    breaks: 'aListedPathStillNamesAFileOrLink',
  },
  {
    name: 'a rule deleted during the listing leaves it cacheable',
    file: 'checkoutListing.tla.ts',
    find: 'pending.stamp.folder === folder && pending.stamp.exclude === exclude',
    replace: 'pending.stamp.folder === folder',
    breaks: 'theOutsideRuleMatchesTheAnswer',
  },
];
