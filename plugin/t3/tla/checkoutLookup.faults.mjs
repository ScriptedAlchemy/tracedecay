const rule = '../src/core/checkoutIdentity.ts';
export default [
  { name: 'a replaced checkout at the same path counts as the bound one', file: rule, find: 'a.checkoutId === b?.checkoutId',
    replace: 'a.root === b?.root', breaks: 'aReplacedCheckoutIsNeverShown' },
  { name: 'a slow first lookup is remembered as a lost checkout', file: rule, find: '=> binding === undefined', replace: '=> false',
    breaks: 'aSlowLookupIsNamed' },
  { name: 'a replaced checkout found after a slow start is forgotten', file: rule, find: '=> binding === undefined', replace: '=> binding == null',
    breaks: 'aCheckoutFoundReplacedStaysRefused' },
  // A slow lookup fails as an Effect, so it never reaches a rule.
  { name: 'a slow lookup discards the index', file: 'checkoutLookup.tla.ts', provenBy: '../test/model/slowLookup.test.ts',
    find: "indexKept = look === 'slow' || matches(look);",
    replace: 'indexKept = matches(look);', breaks: 'aSlowLookupKeepsTheIndex' },
  { name: 'a slow lookup is reported as a refusal', file: 'checkoutLookup.tla.ts', provenBy: '../test/workers/readTimeouts.test.ts',
    find: "reply = look === 'slow' ? 'timeout' : matches(look) ? 'page' : 'refused';", replace: "reply = matches(look) ? 'page' : 'refused';",
    breaks: 'aSlowLookupIsNamed' },
];
