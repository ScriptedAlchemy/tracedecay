import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { HomeStyle } from './architecture.ts';

// The street export batches entry() into each workshop by material. The library
// has a clear gap around the common arch, including its two hanging lanterns.
// Keep that porch at street scale so its planks still meet the walk at z=1.34.
function streetPorch(library: T.Object3D) {
  const porch = new T.Group();
  library.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    const geometry: T.BufferGeometry = part.geometry;
    const positions = geometry.getAttribute('position');
    const index = geometry.getIndex()!;
    const inside = (i: number) => Math.abs(positions.getX(i)) < .77 &&
      positions.getY(i) < 1.69 && (positions.getZ(i) > 1.18 || Math.abs(positions.getZ(i) - .627) < .001);
    const faces: number[] = [];
    for (let i = 0; i < index.count; i += 3) {
      const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
      if (inside(a) && inside(b) && inside(c)) faces.push(a, b, c);
    }
    if (!faces.length) return;
    const selected = new T.BufferGeometry();
    selected.attributes = geometry.attributes;
    selected.setIndex(faces);
    const panel = part.clone();
    panel.geometry = selected.toNonIndexed();
    panel.geometry.computeBoundingBox();
    porch.add(panel);
  });
  return porch;
}

// Keep the six furnished studies, dormers and timber shell in their authored
// coordinates. The export splits them by study for editing. The street draws
// one mesh per finish, shared across addresses and both camera modes.
export function streetHouse(house: T.Group, library: T.Object3D) {
  const finishes = new Map<T.Material, T.BufferGeometry[]>();
  const roof = house.getObjectByName('Dormer_2_•_Shingles') as T.Mesh;
  house.updateMatrixWorld(true);
  house.traverse(part => {
    if (!(part instanceof T.Mesh)) return;
    const pieces = finishes.get(part.material) ?? [];
    pieces.push(part.geometry.applyMatrix4(part.matrixWorld));
    finishes.set(part.material, pieces);
  });
  const building = streetPorch(library);
  const studies = new T.Group();
  studies.name = 'furnished-studies';
  // The bottom step ends just behind the porch. The chimney stays inside the
  // same 4.4-wide foundation as the distant workshops.
  studies.scale.set(.59, 1, .7);
  studies.position.set(0, .012, .45);
  for (const [material, pieces] of finishes) {
    const mesh = new T.Mesh(mergeGeometries(pieces), material);
    if (material === roof.material) mesh.name = 'shingles';
    mesh.geometry.computeBoundingBox();
    mesh.castShadow = mesh.receiveShadow = true;
    studies.add(mesh);
  }
  building.add(studies);
  // The distant workshops' roof glazes (streets.py) distinguish neighbors.
  // Each style owns one finish for the whole kit, with the same texture and
  // vertex buffers as its siblings. The other furnishings stay unchanged.
  const variants = new T.Group();
  for (const [style, { height, glaze }] of Object.entries(workshops)) {
    const variant = building.clone();
    variant.name = style;
    variant.getObjectByName('furnished-studies')!.scale.y = height;
    const tiles = variant.getObjectByName('shingles') as T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>;
    tiles.material = tiles.material.clone();
    tiles.material.vertexColors = false;
    tiles.material.color.set(glaze);
    variants.add(variant);
  }
  return variants;
}

const workshops: Record<HomeStyle, { height: number; glaze: string }> = {
  mill: { height: .89, glaze: '#ec7045' },
  forge: { height: .97, glaze: '#a6504d' },
  library: { height: 1, glaze: '#d45c37' },
  cottage: { height: .86, glaze: '#f5804e' },
  observatory: { height: .99, glaze: '#566492' },
  glasshouse: { height: .93, glaze: '#2f9894' },
};

export function fileFacade(variants: T.Group, style: HomeStyle, stamp: number) {
  const facade = variants.getObjectByName(style)!.clone();
  if (stamp & 1) facade.getObjectByName('furnished-studies')!.scale.x *= -1;
  return facade;
}
