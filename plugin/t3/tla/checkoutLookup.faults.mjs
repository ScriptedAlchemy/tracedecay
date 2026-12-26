export default [
  {
    name: 'a slow first lookup is remembered as a lost checkout',
    file: 'checkoutLookup.tla.ts',
    find: 'bound = look === \'slow\' ? \'unknown\' : look === \'same\' ? \'here\' : \'gone\';',
    replace: 'bound = look === \'same\' ? \'here\' : \'gone\';',
    breaks: 'aSlowLookupIsNeverRemembered',
  },
  {
    name: 'the work is not confirmed after it ran',
    file: 'checkoutLookup.tla.ts',
    find: 'settle(first === \'same\' ? last : first);',
    replace: 'settle(first);',
    breaks: 'aReplacedCheckoutIsNeverShown',
  },
  {
    name: 'a slow lookup discards the index',
    file: 'checkoutLookup.tla.ts',
    find: 'indexKept = look !== \'replaced\';',
    replace: 'indexKept = look === \'same\';',
    breaks: 'aSlowLookupKeepsTheIndex',
  },
  {
    name: 'a slow lookup is reported as a refusal',
    file: 'checkoutLookup.tla.ts',
    find: 'look === \'slow\' ? \'timeout\' : \'refused\';',
    replace: '\'refused\';',
    breaks: 'aSlowLookupIsNamed',
  },
  {
    name: 'a replaced checkout found after a slow start is forgotten',
    file: 'checkoutLookup.tla.ts',
    find: `    bound = first === 'same' ? 'here' : 'gone';`,
    replace: `    if (first === 'same') bound = 'here';`,
    breaks: 'aCheckoutFoundReplacedStaysRefused',
  },
];
