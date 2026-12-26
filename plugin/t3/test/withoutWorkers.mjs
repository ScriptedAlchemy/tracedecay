/** The same release without its project workers. T3 refuses one that then still reads worktrees. */
export function withoutWorkers({ projectWorkers: _workers, evidence: { projectWorktrees: _worktrees, ...evidence }, ...release }) {
  return { ...release, evidence };
}
