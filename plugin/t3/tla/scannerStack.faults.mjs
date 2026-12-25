export default [
  {
    name: 'templates are counted without a limit',
    file: 'scannerStack.tla.ts',
    find: '  if (kept === maxTemplates) return;\n',
    replace: '',
    breaks: 'theScannerNeverAborts',
  },
  {
    name: 'a broken off template gives its room back',
    file: 'scannerStack.tla.ts',
    find: 'export const breakOff = () => {\n  if (depth === 0 || aborted) return;\n  depth -= 1;',
    replace: 'export const breakOff = () => {\n  if (depth === 0 || aborted) return;\n  depth -= 1;\n  kept -= 1;',
    breaks: 'openStringsAreBoundedByTemplates',
  },
  {
    name: 'more templates are kept than the stack can hold',
    file: 'scannerStack.tla.ts',
    find: 'const maxTemplates = 3;',
    replace: 'const maxTemplates = 5;',
    breaks: 'theScannerNeverAborts',
  },
];
