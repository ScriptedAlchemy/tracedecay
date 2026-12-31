// Production graph coverage against a bounded checkout. A request names files or
// folders, the sampler reads requested files in order until its budget runs out,
// and the map may cut nodes to fit. `ab/1` shares a prefix with folder `a`, and
// `c/1` is never requested, so a file outside the request is always present.
import { graphTruncated, isRequested, unreadRequested } from '../src/core/graphCoverage.ts';

type File = { name: string; folder: string };
const checkout: File[] = [
  { name: 'a/1', folder: 'a' }, { name: 'a/2', folder: 'a' },
  { name: 'ab/1', folder: 'ab' }, { name: 'c/1', folder: 'c' },
];
type Request = 'a' | 'ab' | 'a/1' | 'a+ab';
type Budget = 0 | 1 | 2 | 3;
const pathsOf = (request: Request) => request === 'a+ab' ? ['a', 'ab'] : [request];

let asked = false;
let truncated = false;
let missing = false;
let cut = false;

export const graph = (request: Request, budget: Budget, cutNodes: boolean) => {
  if (asked) return;
  const paths = pathsOf(request);
  const requested = checkout.filter(file => isRequested(file.name, paths)).map(file => file.name);
  const sampled = new Set(requested.slice(0, budget));
  const unread = unreadRequested(requested, sampled);
  truncated = graphTruncated({ unread, omitted: checkout.length - sampled.size },
    { nodes: cutNodes ? 1 : 2, allNodes: 2, edges: 1, allEdges: 1 });
  // The intended answer, worked out from folders rather than from path text.
  const wanted = checkout.filter(file => paths.includes(file.folder) || paths.includes(file.name));
  missing = wanted.some(file => !sampled.has(file.name));
  cut = cutNodes;
  asked = true;
};

// Files outside the request never make a complete graph look truncated, and a
// graph missing a requested file or cut to fit always says so. A folder that
// matched `ab` as part of `a` would leave a complete answer marked truncated.
export const truncatedOnlyWhenTheRequestIsIncomplete = () => !asked || truncated === (missing || cut);
