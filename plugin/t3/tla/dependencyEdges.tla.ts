// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// The edges of a `dependencies` answer, for every list of up to two relations between the queried file and two others,
// in every order. No rule compares more than two. `found` is one relation from between() in projectQuery() of plugin/t3/engine.mjs.
import { dependencyEdges } from '../src/core/dependencyEdges.mjs';

type File = 'queried' | 'a' | 'b';
type Kind = 'imports' | 'calls';
type Relation = { from: File; to: File; kind: Kind; at: 1 | 2; site: 'here' };

let relations: Relation[] = [];

// Relations that leave the queried file, reach it, stay in it, or join two others.
const pairs = {
  out: { from: 'queried', to: 'a' }, outToB: { from: 'queried', to: 'b' }, into: { from: 'a', to: 'queried' },
  own: { from: 'queried', to: 'queried' }, apart: { from: 'a', to: 'b' },
} as const;

export const found = (pair: 'out' | 'outToB' | 'into' | 'own' | 'apart', kind: Kind, at: 1 | 2) => {
  if (relations.length === 2) return;
  relations = [...relations, { ...pairs[pair], kind, at, site: 'here' }];
};

const imports = () => dependencyEdges('queried', 'imports', relations);
const importers = () => dependencyEdges('queried', 'imported-by', relations);

export const edgesLeadTheAskedWay = () => imports().every(edge => edge.from === 'queried' && edge.to !== 'queried') &&
  importers().every(edge => edge.to === 'queried' && edge.from !== 'queried');
export const everyEdgeWasFound = () => [...imports(), ...importers()].every(edge => relations.some(row =>
  row.from === edge.from && row.to === edge.to && row.kind === edge.kind && row.at === edge.at));
export const everyRelatedFileIsJoined = () => relations.every(row => row.from === row.to ||
  ((row.from !== 'queried' || imports().some(edge => edge.to === row.to && edge.kind === row.kind)) &&
    (row.to !== 'queried' || importers().some(edge => edge.from === row.from && edge.kind === row.kind))));
export const everyStatementIsKept = () => relations.every(row => row.kind !== 'imports' || row.from !== 'queried' || row.to === 'queried' ||
  imports().filter(edge => edge.kind === 'imports' && edge.to === row.to && edge.at === row.at).length === 1);
export const aCallIsShownOnceAtItsFirstSite = () => imports().every(edge => edge.kind !== 'calls' ||
  (relations.every(row => row.kind !== 'calls' || row.from !== edge.from || row.to !== edge.to || row.at >= edge.at) &&
    imports().filter(other => other.kind === 'calls' && other.to === edge.to).length === 1));
