import type { District } from './fileMap';
import type { ReachabilityMeasurementV1 } from '../../contracts/generated';

export type Findings = {
  candidates: ReachabilityMeasurementV1['candidates'];
  unmounted: ReachabilityMeasurementV1['unmounted'];
};
export type WarningCount = { symbols: number; files: number };

// The same leaf can carry both findings. Counts use the actual tree, including
// address ranges, so src/a cannot accidentally absorb the results for src/ab.
export function indexFindings(root: District, report: Findings) {
  const byPath = new Map<string, Findings>();
  const counts = new Map<District, WarningCount>();
  function row(path: string) {
    let finding = byPath.get(path);
    if (!finding) {
      finding = { candidates: [], unmounted: [] };
      byPath.set(path, finding);
    }
    return finding;
  }
  for (const symbol of report.candidates) row(symbol.path).candidates.push(symbol);
  for (const file of report.unmounted) row(file.path).unmounted.push(file);
  const outside = new Set(byPath.keys());
  function visit(item: District) {
    const found = item.file && byPath.get(item.path);
    if (found) outside.delete(item.path);
    const result = { symbols: found?.candidates.length ?? 0, files: found?.unmounted.length ?? 0 };
    for (const child of item.children) {
      const sub = visit(child);
      result.symbols += sub.symbols;
      result.files += sub.files;
    }
    if (result.symbols || result.files) counts.set(item, result);
    return result;
  }
  visit(root);
  return { counts, byPath, outside };
}

export function warningLabel({ symbols, files }: WarningCount) {
  return [files && files + ' unmounted', symbols && symbols + ' possible unused'].filter(Boolean).join(' · ');
}
