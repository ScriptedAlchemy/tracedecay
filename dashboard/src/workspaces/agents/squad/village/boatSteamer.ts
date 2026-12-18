import type { Group } from 'three';
import { BoatSurface, gold, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, shape, tau, v } from './models.ts';

const red = '#db3927', cream = '#ffe1a1', iron = '#382c39';
const sides = [-1, 1];

function turned(radius: number, height: number, bands: [string, number, number][]) {
  const skin = new BoatSurface();
  for (const [tone, r, y] of bands) {
    skin.grid(tone, 20, 1, (u, t) => {
      const width = t ? r : radius;
      return v(Math.sin(tau * u) * width, t ? y : height, Math.cos(tau * u) * width);
    });
    radius = r;
    height = y;
  }
  return skin.finish();
}

const rim = turned(0.43, -0.025, [
  ['#9a2827', 0.43, 0.025], [red, 0.414, 0.035], [gold, 0.399, 0.035],
  [red, 0.36, 0.035], ['#902428', 0.36, -0.025], [red, 0.43, -0.025],
]);
const funnel = turned(0.162, 0, [
  [iron, 0.162, 0.09], [gold, 0.123, 0.123], [iron, 0.123, 0.55],
  [red, 0.124, 0.72], [cream, 0.124, 0.819], [red, 0.124, 0.99],
  [gold, 0.139, 1.016], [iron, 0.139, 1.13], [iron, 0.198, 1.269],
  [gold, 0.198, 1.304], [cream, 0.154, 1.304], [iron, 0.113, 1.17],
  ['#201c29', 0, 1.17],
]);

function paddleWheel(boat: Group, side: number) {
  const wheel = group(boat, side * 0.927, 0.313, -0.205);
  wheel.name = 'paddle-wheel';
  wheel.rotation.z = -side * Math.PI / 2;
  shape(wheel, rim, painted, 0, 0.051, 0);
  for (let i = 0; i < 10; i++) {
    const spoke = group(wheel);
    spoke.rotation.y = tau * i / 10;
    box(spoke, red, 0, 0.041, 0.249, 0.048, 0.053, 0.459);
    box(spoke, '#b92424', 0, 0, 0.471, 0.05, 0.194, 0.109);
    box(spoke, '#f35c32', 0, 0, 0.522, 0.056, 0.199, 0.027);
  }
  disc(wheel, iron, 0, -0.079, 0, 0.077, 0.235);
  disc(wheel, red, 0, 0.049, 0, 0.134, 0.077);
  disc(wheel, gold, 0, 0.101, 0, 0.093, 0.034);
  disc(wheel, shadow, 0, 0.12, 0, 0.049, 0.024);
}

function windows(parent: Group, glass: string, y: number, w: number, h: number, d: number) {
  box(parent, glass, 0, y, 0, w, h, d);
  for (const side of sides) {
    box(parent, oak, 0, y + side * h / 2, 0, w + 0.066, 0.05, d + 0.066);
    for (const x of [-0.5, -1 / 6, 1 / 6, 0.5])
      box(parent, oak, x * w, y, side * d / 2, 0.047, h, 0.05);
    for (const z of [-0.25, 0, 0.25])
      box(parent, oak, side * w / 2, y, z * d, 0.05, h, 0.045);
  }
}

export function steamer(boat: Group, accent: string, furled: boolean) {
  const glass = furled ? '#896054' : '!#ffed99';
  const salon = group(boat, 0, 0, -0.631);
  salon.name = 'salon';
  box(salon, oak, 0, 0.493, 0, 1.069, 0.286, 1.224);
  box(salon, cream, 0, 0.541, 0, 1.086, 0.117, 1.242);
  windows(salon, glass, 0.75, 1.02, 0.24, 1.18);
  box(salon, gold, 0, 0.913, 0, 1.21, 0.051, 1.348);
  box(salon, accent, 0, 0.967, 0, 1.23, 0.072, 1.365);

  const pilot = group(boat, 0, 0, -0.302);
  pilot.name = 'pilothouse';
  box(pilot, cream, 0, 1.071, 0, 0.743, 0.155, 0.538);
  windows(pilot, glass, 1.303, 0.704, 0.312, 0.5);
  const whistle = group(pilot, 0, 1.62, -0.19);
  whistle.name = 'steam-whistle';
  disc(whistle, oak, 0, 0.035, 0, 0.071, 0.08);
  disc(whistle, gold, 0, 0.147, 0, 0.042, 0.169);
  disc(whistle, shadow, 0, 0.152, 0, 0.044, 0.031);
  disc(whistle, cream, 0, 0.233, 0, 0.055, 0.029);
  for (const side of sides) {
    box(salon, oak, side * 0.52, 0.797, 0, 0.025, 0.021, 1.18);
    box(salon, oak, 0, 0.797, side * 0.599, 1.02, 0.021, 0.025);
    box(pilot, gold, side * 0.372, 1.065, 0, 0.015, 0.024, 0.54);
    box(pilot, gold, 0, 1.065, side * 0.27, 0.748, 0.024, 0.015);
    paddleWheel(boat, side);
    shape(boat, funnel, painted, side * 0.36, 0.992, -1.012).name = 'smokestack';
    const roof = group(pilot, side * 0.232, 1.529, 0);
    roof.rotation.z = -side * 0.168;
    box(roof, accent, 0, 0, 0, 0.477, 0.084, 0.731);
    for (const z of [-0.355, 0.355]) box(roof, gold, 0, 0, z, 0.479, 0.09, 0.034);
    for (const z of [-0.16, 0.16]) box(roof, oak, 0, 0.044, z, 0.476, 0.024, 0.033);
  }
  box(pilot, gold, 0, 1.615, 0, 0.067, 0.039, 0.747);
  const tip = v(-0.431, 3.225, 0.127);
  spar(boat, oak, v(tip.x, 0.35, tip.z), tip, 0.037).name = 'mast';
  for (const y of [0.451, 1.473, 2.662, 3.168]) disc(boat, gold, tip.x, y, tip.z, 0.052, 0.039);
  ball(boat, gold, tip.x, tip.y, tip.z, 0.068);
  return tip;
}
