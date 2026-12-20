// The packer embeds the same release as the npm manifest. Running the
// unbundled sources must not claim to be an installed release.
declare const __TRACEDECAY_STANDALONE_VERSION__: string;

const packaged = typeof __TRACEDECAY_STANDALONE_VERSION__ !== 'undefined';
export const standaloneCommand = packaged ? 'tracedecay' : 'standalone.mjs';
export const standaloneServerInfo = {
  name: 'TraceDecay',
  version: packaged ? __TRACEDECAY_STANDALONE_VERSION__ : 'development',
} as const;
