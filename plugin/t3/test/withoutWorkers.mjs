/** The same release without its project workers. T3 refuses one that then still reads folders or worktrees.
 * @param {ReturnType<typeof import('../src/release.ts').traceDecayRelease>} manifest
 */
export function withoutWorkers(manifest) {
  const { projectWorkers: _workers, evidence: { projectWorktrees: _worktrees, projectFolder: _folder, checkoutExclusions: _exclusions, ...evidence } = {}, ...release } = manifest;
  return { ...release, evidence };
}
