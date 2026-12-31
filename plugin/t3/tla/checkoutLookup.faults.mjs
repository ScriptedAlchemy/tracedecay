export default [
  {
    name: 'a replaced checkout at the same path counts as the bound one',
    file: '../src/core/checkoutIdentity.mjs',
    find: 'a.checkoutId === b?.checkoutId',
    replace: 'a.root === b?.root',
    breaks: 'aReplacedCheckoutIsNeverShown',
  },
  {
    name: 'a slow first lookup is remembered as a lost checkout',
    file: 'checkoutLookup.tla.ts',
    find: "bound = look === 'slow' ? 'unknown' : matches(look) ? 'here' : 'gone';",
    replace: "bound = matches(look) ? 'here' : 'gone';",
    breaks: 'aSlowLookupIsNeverRemembered',
  },
  {
    name: 'the work is not confirmed after it ran',
    file: 'checkoutLookup.tla.ts',
    find: 'settle(matches(first) ? last : first);',
    replace: 'settle(first);',
    breaks: 'aReplacedCheckoutIsNeverShown',
  },
  {
    name: 'a slow lookup discards the index',
    file: 'checkoutLookup.tla.ts',
    find: "indexKept = look === 'slow' || matches(look);",
    replace: 'indexKept = matches(look);',
    breaks: 'aSlowLookupKeepsTheIndex',
  },
  {
    name: 'a slow lookup is reported as a refusal',
    file: 'checkoutLookup.tla.ts',
    find: "reply = look === 'slow' ? 'timeout' : matches(look) ? 'page' : 'refused';",
    replace: "reply = matches(look) ? 'page' : 'refused';",
    breaks: 'aSlowLookupIsNamed',
  },
  {
    name: 'a replaced checkout found after a slow start is forgotten',
    file: 'checkoutLookup.tla.ts',
    find: "    bound = matches(first) ? 'here' : 'gone';",
    replace: "    if (matches(first)) bound = 'here';",
    breaks: 'aCheckoutFoundReplacedStaysRefused',
  },
];
