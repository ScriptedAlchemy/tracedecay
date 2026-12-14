import * as T from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { group, shape, v, type Paint } from './models.ts';

// These profiles are shared by the street-scale and landmark buildings. The
// openings and concave edges are geometry, so they survive an oblique camera
// and cast the same shadow before and after instancing.
function extrude(profile: T.Shape, depth = 1, bevel = 0.012, curveSegments = 8) {
  const geometry = mergeVertices(new T.ExtrudeGeometry(profile, {
    depth, steps: 1, curveSegments, bevelEnabled: bevel > 0,
    bevelSize: bevel, bevelThickness: bevel, bevelSegments: 1,
  }));
  geometry.userData.shared = true;
  return geometry;
}

function archOutline(inset = 0) {
  const outline = new T.Shape();
  outline.moveTo(-0.5 + inset, inset);
  outline.lineTo(0.5 - inset, inset);
  outline.lineTo(0.5 - inset, 0.65);
  outline.absellipse(0, 0.65, 0.5 - inset, 0.35 - inset, 0, Math.PI, false, 0);
  outline.closePath();
  return outline;
}

const head = extrude(archOutline(), 1, 0, 6);
const surround = archOutline();
surround.holes.push(archOutline(0.1));
const frame = extrude(surround, 1, 0.008, 6);
// Keep the normalized frame inside its declared width/height/depth envelope.
frame.computeBoundingBox();
const bounds = frame.boundingBox!.clone();
frame.translate(-bounds.min.x, -bounds.min.y, -bounds.min.z);
frame.scale(1 / (bounds.max.x - bounds.min.x), 1 / (bounds.max.y - bounds.min.y),
  1 / (bounds.max.z - bounds.min.z));
frame.translate(-0.5, 0, 0);

/** An arched panel with its bottom at y and its back at z. */
export function archedPanel(parent: T.Object3D, color: Paint, x: number, y: number, z: number,
  width: number, height: number, depth: number) {
  return shape(parent, head, color, x, y, z, width, height, depth);
}

/** A hollow dressed frame; unlike a disc on a rectangle, its opening stays open. */
export function archedFrame(parent: T.Object3D, color: Paint, x: number, y: number, z: number,
  width: number, height: number, depth: number) {
  return shape(parent, frame, color, x, y, z, width, height, depth);
}

const wedges = new Map<string, T.BufferGeometry>();
function wedgeGeometry(segments: number, relativeThickness: number) {
  const key = `${segments}:${relativeThickness.toFixed(4)}`;
  const prior = wedges.get(key);
  if (prior) return prior;
  const half = Math.PI / (2 * segments) - 0.012;
  const outline = new T.Shape();
  const inner = 1 - relativeThickness / 2, outer = 1 + relativeThickness / 2;
  outline.absarc(0, 0, outer, -half, half, false);
  outline.absarc(0, 0, inner, half, -half, true);
  outline.closePath();
  const geometry = extrude(outline, 1, 0.004);
  wedges.set(key, geometry);
  return geometry;
}

/** Wedge-cut voussoirs, centred on the opening's spring line. */
export function archStones(parent: T.Object3D, x: number, y: number, z: number, radius: number,
  thickness: number, depth: number, colors: readonly string[], count = 9) {
  const arch = group(parent, x, y, z);
  arch.name = 'dressed-arch';
  const geometry = wedgeGeometry(count, thickness / radius);
  for (let i = 0; i < count; i++) {
    const key = i === Math.floor(count / 2);
    const stone = shape(arch, geometry, colors[i % colors.length]!, 0, 0,
      key ? 0.012 : 0, radius, radius, depth);
    stone.rotation.z = (i + 0.5) * Math.PI / count;
    stone.name = key ? 'keystone' : 'voussoir';
  }
  return arch;
}

const bracketProfile = new T.Shape();
bracketProfile.moveTo(0, 0);
bracketProfile.lineTo(0.78, 0);
bracketProfile.lineTo(0.78, -0.13);
bracketProfile.bezierCurveTo(0.64, -0.11, 0.49, -0.19, 0.35, -0.38);
bracketProfile.bezierCurveTo(0.24, -0.55, 0.23, -0.74, 0.12, -0.8);
bracketProfile.lineTo(0, -0.8);
bracketProfile.closePath();
const bracket = extrude(bracketProfile, 1, 0.012).translate(0, 0, -0.5);
// Profile horizontal is the projection away from a wall; extrusion is its width.
bracket.rotateY(-Math.PI / 2);

export function curvedBracket(parent: T.Object3D, color: Paint, x: number, y: number, z: number,
  width: number, height: number, reach: number, out = 1) {
  const support = group(parent, x, y, z);
  support.name = 'carved-bracket';
  if (out < 0) support.rotation.y = Math.PI;
  shape(support, bracket, color, 0, 0, 0, width, height / 0.8, reach / 0.78);
  return support;
}

const fasciaProfile = new T.Shape();
fasciaProfile.moveTo(-0.5, 0.5);
fasciaProfile.lineTo(0.5, 0.5);
fasciaProfile.lineTo(0.5, -0.17);
fasciaProfile.quadraticCurveTo(0.28, -0.13, 0.2, -0.32);
fasciaProfile.quadraticCurveTo(0, -0.66, -0.2, -0.32);
fasciaProfile.quadraticCurveTo(-0.28, -0.13, -0.5, -0.17);
fasciaProfile.closePath();
const fascia = extrude(fasciaProfile, 1, 0.014).translate(0, 0, -0.5);

export function carvedFascia(parent: T.Object3D, color: Paint, a: T.Vector3, b: T.Vector3,
  height: number, depth: number, repeat: number) {
  const edge = group(parent);
  edge.name = 'carved-fascia';
  const length = a.distanceTo(b), count = Math.max(2, Math.round(length / repeat));
  const direction = b.clone().sub(a).normalize();
  const up = v(0, 1, 0).addScaledVector(direction, -direction.y).normalize();
  const normal = direction.clone().cross(up).normalize();
  const orientation = new T.Quaternion().setFromRotationMatrix(new T.Matrix4().makeBasis(direction, up, normal));
  for (let i = 0; i < count; i++) {
    const at = a.clone().lerp(b, (i + 0.5) / count);
    const piece = shape(edge, fascia, color, at.x, at.y, at.z, length / count, height, depth);
    piece.quaternion.copy(orientation);
  }
  return edge;
}

export type WallOpening = Readonly<{
  x: number; bottom: number; width: number; height: number; round?: boolean; flat?: boolean;
}>;
const walls = new Map<string, T.BufferGeometry>();

/** A thick front wall with real window/door apertures and preserved outer bounds. */
export function piercedWall(parent: T.Object3D, color: Paint, width: number, height: number,
  depth: number, openings: readonly WallOpening[]) {
  const key = JSON.stringify([width, height, depth, openings]);
  let geometry = walls.get(key);
  if (!geometry) {
    const wall = new T.Shape([new T.Vector2(-width / 2, 0), new T.Vector2(width / 2, 0),
      new T.Vector2(width / 2, height), new T.Vector2(-width / 2, height)]);
    for (const opening of openings) {
      const hole = new T.Path(), radius = opening.width / 2;
      if (opening.round) {
        hole.absellipse(opening.x, opening.bottom + opening.height / 2,
          radius, opening.height / 2, 0, Math.PI * 2, true, 0);
      } else if (opening.flat) {
        hole.moveTo(opening.x - radius, opening.bottom);
        hole.lineTo(opening.x + radius, opening.bottom);
        hole.lineTo(opening.x + radius, opening.bottom + opening.height);
        hole.lineTo(opening.x - radius, opening.bottom + opening.height);
        hole.closePath();
      } else {
        const spring = opening.bottom + opening.height - radius;
        hole.moveTo(opening.x - radius, opening.bottom);
        hole.lineTo(opening.x + radius, opening.bottom);
        hole.lineTo(opening.x + radius, spring);
        hole.absarc(opening.x, spring, radius, 0, Math.PI, false);
        hole.closePath();
      }
      wall.holes.push(hole);
    }
    geometry = extrude(wall, depth, 0);
    walls.set(key, geometry);
  }
  const facade = shape(parent, geometry, color, 0, 0, 0);
  facade.name = 'pierced-wall';
  return facade;
}
