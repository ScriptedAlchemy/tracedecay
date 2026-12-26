/** The same release without its project workers. T3 refuses one that then still reads worktrees.
 * @param {ReturnType<typeof import('../src/release.ts').traceDecayRelease>} manifest
 */
export function withoutWorkers(manifest) {
  const { projectWorkers: _workers, evidence: { projectWorktrees: _worktrees, ...evidence } = {}, ...release } = manifest;
  return { ...release, evidence };
}
