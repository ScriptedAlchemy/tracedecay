import { gzipSync, strToU8 } from 'fflate';

/**
 * A bundler loader that keeps the TypeScript compiler as compressed text until
 * it is first used. Node parses and retains the whole of a script it starts, and
 * the compiler is most of the worker's. Every release target must carry the same
 * worker, so the encoder is a locked package: Node's own zlib can change its output.
 */
export default function packCompiler(source) {
  const [license] = /^\/\*![\s\S]*?\*\//.exec(source) ?? [];
  if (!license) throw new Error('The compiler no longer starts with its license.');
  const packed = Buffer.from(gzipSync(strToU8(source), { level: 9, mtime: 0 })).toString('base64');
  // The name and the line numbers in a stack trace are those of the published file.
  return `${license}
const source = process.getBuiltinModule('node:zlib').gunzipSync(Buffer.from('${packed}', 'base64')).toString();
process.getBuiltinModule('node:vm').compileFunction(source, ['module', 'exports', 'require', '__filename', '__dirname'],
  { filename: 'typescript.js' })(module, module.exports, process.getBuiltinModule, 'typescript.js', '.');
`;
}
