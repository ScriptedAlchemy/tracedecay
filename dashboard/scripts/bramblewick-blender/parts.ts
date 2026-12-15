import * as T from 'three';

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
    throw new Error(`Part "${selector}" matched ${matches.length} objects. Use an ID from source.json. ` +
      candidates.slice(0, 12).map(p => p.id + ' ' + p.name).join(', '));
  }

  return { parts, resolve, ids };
}
