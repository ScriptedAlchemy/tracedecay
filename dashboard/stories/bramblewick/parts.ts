import * as T from 'three';
import { batch } from '../../src/workspaces/agents/squad/village/models.ts';

export function indexParts(root: T.Group) {
  const nodes = new Map<string, T.Object3D>();
  const ids = new Map<T.Object3D, string>();
  const geometryNodes = new Set<T.Object3D>();
  root.traverse(node => {
    if (!('geometry' in node)) return;
    for (let p: T.Object3D | null = node; p && !geometryNodes.has(p); p = p.parent) geometryNodes.add(p);
  });
  const parts: {
    id: string;
    name: string;
    type: string;
    geometry?: string;
    children: number;
    visible: boolean;
    tint?: string;
    label: string;
  }[] = [];

  function visit(node: T.Object3D, id: string, parent: string, visible: boolean) {
    if (!geometryNodes.has(node)) return;
    visible &&= node.visible;
    const geometry = node instanceof T.Mesh ? node.geometry.type : undefined;
    const label = [parent, node.name || geometry || node.type].filter(Boolean).join(' / ');
    if (id) {
      nodes.set(id, node);
      ids.set(node, id);
      parts.push({
        id, name: node.name, type: node.type, geometry, children: node.children.length,
        visible, tint: node.userData.tint, label,
      });
    }
    node.children.forEach((child, i) => visit(child, id ? id + '/' + i : String(i), id ? label : '', visible));
  }
  visit(root, '', '', true);

  function resolve(selector: string | undefined) {
    if (selector === undefined) return root;
    const exact = nodes.get(selector);
    if (exact) return exact;
    const matches = parts.filter(p => p.name && p.name === selector);
    if (matches.length === 1) return nodes.get(matches[0]!.id)!;
    const candidates = matches.length ? matches : parts.filter(p => p.name);
    throw new Error(`Part "${selector}" matched ${matches.length} objects. Use an ID from --parts. ` +
      candidates.slice(0, 12).map(p => p.id + ' ' + p.name).join(', '));
  }

  return { parts, resolve, ids };
}

export function isolate(subject: T.Object3D) {
  subject.updateWorldMatrix(true, true);
  const copy = subject.clone();
  copy.matrix.copy(subject.matrixWorld);
  copy.matrixAutoUpdate = false;
  copy.visible = true;
  const model = new T.Group();
  model.add(copy);
  const hidden: T.Object3D[] = [];
  const deferred: T.Object3D[] = [];
  model.traverse(node => {
    if (!node.visible) hidden.push(node);
    if (node.userData.previewBatch) deferred.push(node);
  });
  hidden.forEach(node => node.removeFromParent());
  const bounds = new T.Box3().setFromObject(model, true);
  const size = bounds.getSize(new T.Vector3());
  const span = size.length();
  if (!Number.isFinite(span) || span === 0) throw new Error('The selected model has no finite, visible geometry.');
  for (const node of deferred.reverse()) batch(node);
  batch(model);
  model.scale.setScalar(2 / span);
  model.position.copy(bounds.getCenter(new T.Vector3())).multiplyScalar(-2 / span);
  return { model, size: size.toArray(), half: size.divideScalar(span) };
}
