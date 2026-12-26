// The parts of the map that need the TypeScript compiler. The standalone package
// ships them as one file, which engine.mjs loads for the first place drawn from
// JavaScript or TypeScript.
export { analyze } from '../../dashboard/scripts/bramblewick-index/analyze.mjs';
export { sourceStructure } from '../../dashboard/scripts/bramblewick-index/structure.mjs';
