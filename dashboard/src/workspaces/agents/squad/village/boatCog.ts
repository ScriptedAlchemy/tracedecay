import type { DeckPlan } from './boatDesign.ts';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, shape, v } from './models.ts';

const sides = [-1, 1];
const yardCenter = 0.226, halfSpan = 1.125;
const blue = '#3976a7', ivory = '#fff0c9';
const stripes = [blue, ivory, blue, ivory, blue, ivory, blue];

function cloth(u: number, t: number) {
  const arch = Math.sin(Math.PI * u);
  const belly = Math.sin(Math.PI * t);
  return v(yardCenter + (u - 0.5) * (2.03 + 0.17 * t + 0.09 * belly),
    t * (-1.19 + 0.126 * arch + 0.095 * u), 0.077 + 0.14 * belly + arch * (0.25 * belly + 0.16 * t));
}

function squareSail() {
  const canvas = new BoatSurface();
  for (const side of sides) {
    const face = (u: number, t: number) => cloth(u, t).add(v(0, 0, side * 0.003));
    stripes.forEach((color, i) => {
      canvas.grid(color, 3, 8, (u, t) => face((i + u) / stripes.length, t * 0.975), side > 0);
    });
    for (const edge of [0.016, 0.974])
      canvas.grid('#a8c8cc', 1, 8, (u, t) => face(edge + u * 0.01, t * 0.975).add(v(0, 0, side * 0.004)), side > 0);
    canvas.grid(gold, 21, 1, (u, t) => face(u, 0.975 + 0.025 * t), side > 0);
  }
  return canvas.finish();
}
const canvas = squareSail();

export const cog: DeckPlan = (boat, accent, furled) => {
  const castle = group(boat, 0, 0, -1.041);
  castle.name = 'sterncastle';
  box(castle, oak, 0, 0.57, 0, 1.025, 0.44, 0.604);
  box(castle, shadow, 0, 0.845, 0, 1.04, 0.225, 0.61);
  const light = furled ? '#957979' : '!#ffed99';
  for (const s of sides) {
    for (const d of sides) {
      box(castle, '#bb6736', s * 0.517, 0.665, d * 0.305, 0.078, 0.626, 0.075);
      box(castle, light, s * 0.525, 0.845, d * 0.119, 0.019, 0.148, 0.19);
      for (const x of [0.23, 0.396])
        box(castle, light, s * x, 0.845, d * 0.308, 0.127, 0.148, 0.021);
    }
    box(castle, '#a3582e', 0, 0.666, s * 0.317, 0.262, 0.594, 0.043);
    for (const x of [-0.065, 0.065])
      box(castle, oak, x, 0.668, s * 0.34, 0.012, 0.576, 0.013);
    for (const y of [0.507, 0.86])
      box(castle, shadow, 0, y, s * 0.348, 0.265, 0.035, 0.022);
    box(castle, accent, 0, 0.852, s * 0.361, 0.124, 0.124, 0.025).rotation.z = Math.PI / 4;
    box(castle, gold, 0, 0.852, s * 0.376, 0.071, 0.071, 0.016).rotation.z = Math.PI / 4;
  }
  ball(castle, gold, 0.087, 0.667, 0.356, 0.027);
  box(castle, oak, 0, 0.986, 0, 1.224, 0.098, 0.782);
  box(castle, accent, 0, 1.012, 0, 1.242, 0.073, 0.798);
  box(castle, gold, 0, 1.055, 0, 1.277, 0.034, 0.829);
  for (let i = -4; i <= 4; i++)
    box(castle, i % 2 ? '#ce8445' : '#e4a45f', i * 0.135, 1.077, 0, 0.128, 0.034, 0.771);
  for (const s of sides) {
    for (let i = -3; i <= 3; i++)
      box(castle, oak, i * 0.194, 1.18, s * 0.363, 0.055, 0.237, 0.056);
    for (let i = -1; i <= 1; i++)
      box(castle, oak, s * 0.582, 1.18, i * 0.18, 0.055, 0.237, 0.056);
    box(castle, '#ce7532', 0, 1.285, s * 0.363, 1.242, 0.057, 0.082);
    box(castle, '#ce7532', s * 0.582, 1.285, 0, 0.082, 0.057, 0.644);
    for (const d of sides) box(castle, gold, s * 0.582, 1.329, d * 0.363, 0.092, 0.052, 0.092);
  }
  for (const s of sides) {
    const bale = group(boat, s * 0.411, 0.498, -0.42);
    bale.name = 'cargo';
    box(bale, '#bb6736', 0, 0, 0, 0.39, 0.3, 0.38);
    for (const d of sides) box(bale, hemp, d * 0.116, 0, 0, 0.03, 0.317, 0.401);
    box(bale, oak, 0, 0, 0, 0.403, 0.311, 0.046);
    for (const y of [-0.05, 0.05]) box(bale, oak, 0, y, 0, 0.394, 0.012, 0.39);
  }

  const rig = group(boat, -0.365, 0, 0.09);
  rig.rotation.y = 0.69;
  rig.name = 'square-rig';
  spar(rig, oak, v(0, 0.34), v(0, 3.23), 0.05).name = 'mast';
  ball(rig, gold, 0, 3.23, 0, 0.072);
  for (const y of [0.409, 0.493, 2.633, 3.164])
    disc(rig, y < 1 ? shadow : gold, 0, y, 0, 0.067, 0.046);
  const yard = group(rig, 0, furled ? 1.73 : 2.56);
  yard.name = 'yard';
  spar(yard, oak, v(yardCenter - halfSpan, 0, 0.077), v(yardCenter + halfSpan, 0, 0.077), 0.041);
  for (const s of sides) {
    const x = yardCenter + s * halfSpan;
    ball(yard, gold, x, 0, 0.077, 0.046);
    spar(rig, hemp, v(0, 2.64), v(x, yard.position.y, 0.077), 0.012);
    const clew = furled ? v(x, -0.041, 0.077) : cloth(s < 0 ? 0 : 1, 1);
    if (!furled) ball(yard, gold, clew.x, clew.y, clew.z, 0.039);
    const pin = s < 0 ? v(-0.65, 0.46, 0.705) : v(0.662, 0.714, -1.18);
    clew.add(yard.position).applyQuaternion(rig.quaternion).add(rig.position);
    spar(boat, hemp, clew, pin, 0.013);
  }
  if (furled) {
    const roll = group(yard, yardCenter, -0.064, 0.088);
    roll.name = 'furled-sail';
    stripes.forEach((color, i) => {
      disc(roll, color, (i - 3) * 0.29, 0, 0, 0.103, 0.29).rotation.z = Math.PI / 2;
    });
    for (const x of [-0.724, 0, 0.724])
      disc(roll, accent, x, 0, 0, 0.116, 0.048).rotation.z = Math.PI / 2;
  } else {
    shape(yard, canvas, painted, 0, 0, 0).name = 'sail';
  }
  return v(rig.position.x, 3.23, rig.position.z);
};
