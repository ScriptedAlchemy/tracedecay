import * as T from 'three';
import { shape, type Paint } from './models.ts';
import { finishSurface } from './surfaces.ts';

// Faces and hands use the same smooth geometry at every size; the small stone
// primitive used by the landscape would turn an eyelid into a faceted pebble.
const rounded = new T.SphereGeometry(1, 20, 14);
const lid = new T.TorusGeometry(0.5, 0.045, 6, 20, Math.PI);
const outline = new T.Shape();
outline.moveTo(0, -0.5);
outline.bezierCurveTo(-0.47, -0.49, -0.54, -0.14, -0.31, 0.2);
outline.quadraticCurveTo(-0.1, 0.48, 0, 0.55);
outline.quadraticCurveTo(0.1, 0.48, 0.31, 0.2);
outline.bezierCurveTo(0.54, -0.14, 0.47, -0.49, 0, -0.5);
const ear = new T.ExtrudeGeometry(outline, {
  depth: 0.13, steps: 1, bevelEnabled: true, bevelThickness: 0.04,
  bevelSize: 0.035, bevelSegments: 2, curveSegments: 8,
});
ear.computeBoundingBox();
const earSize = ear.boundingBox!.getSize(new T.Vector3());
ear.center();
ear.scale(1 / earSize.x, 1 / earSize.y, 1 / earSize.z);

export function characterBall(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height = width, depth = width) {
  return shape(parent, rounded, colour, x, y, z, width, height, depth);
}

export function pointedEar(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number, depth: number) {
  return shape(parent, ear, colour, x, y, z, width, height, depth);
}

export function eyelid(parent: T.Object3D, colour: Paint, x: number, y: number, z: number,
  width: number, height: number) {
  return shape(parent, lid, colour, x, y, z, width, height, width * 0.4);
}

export function finishCharacter(root: T.Object3D, cloth: readonly string[], metal: readonly string[]) {
  finishSurface(root, 'fabric', part => cloth.includes(part.userData.tint));
  finishSurface(root, 'metal', part => metal.includes(part.userData.tint));
}
