import type { Group } from 'three';
import { BoatSurface, gold, hemp, oak, painted, shadow, spar } from './boatTimbers.ts';
import { ball, box, disc, group, point, shape, tau, v } from './models.ts';

const cream = '#ffedc2', vermilion = '#dc5429';

function lifeRing() {
  const ring = new BoatSurface();
  for (let i = 0; i < 16; i++) {
    ring.grid(i % 4 === 0 ? cream : vermilion, 1, 5, (u, t) => {
      const a = tau * (i + u) / 16, radius = 0.137 + 0.04 * Math.cos(t * tau);
      return v(0.04 * Math.sin(t * tau), radius * Math.cos(a), radius * Math.sin(a));
    });
  }
  return ring.finish();
}
const buoy = lifeRing();

function pilothouse(boat: Group, accent: string, furled: boolean) {
  const house = group(boat, 0, 0, -0.888);
  house.name = 'pilothouse';
  const glass = furled ? '#6c5655' : '!#ffea92';
  box(house, oak, 0, 0.626, 0, 0.98, 0.56, 0.696);
  for (const y of [0.47, 0.596, 0.722, 0.848])
    box(house, '#b96935', 0, y, 0, 0.998, 0.114, 0.714);
  box(house, shadow, 0, 1.113, 0, 1.008, 0.41, 0.729);
  box(house, accent, 0, 0.9, 0, 1.057, 0.111, 0.77);
  box(house, gold, 0, 0.961, 0, 1.088, 0.043, 0.798);
  for (const s of [-1, 1]) {
    for (const x of [-0.32, 0, 0.32]) {
      box(house, glass, x, 1.134, s * 0.367, 0.268, 0.24, 0.02);
      box(house, oak, x, 1.194, s * 0.38, 0.278, 0.021, 0.02);
    }
    for (const z of [-0.166, 0.166]) {
      box(house, glass, s * 0.51, 1.134, z, 0.02, 0.24, 0.267);
      box(house, oak, s * 0.523, 1.194, z, 0.02, 0.021, 0.278);
      box(house, oak, s * 0.469, 0.863, Math.sign(z) * 0.335, 0.1, 0.907, 0.09);
    }
    shape(house, buoy, painted, s * 0.548, 0.768, 0).name = 'lifebuoy';
    const roof = group(house, s * 0.296, 1.359, 0);
    roof.rotation.z = -s * 0.152;
    box(roof, accent, 0, 0, 0, 0.61, 0.104, 0.908);
    for (const z of [-0.441, 0.441]) box(roof, cream, 0, 0, z, 0.613, 0.108, 0.049);
    for (const z of [-0.224, 0, 0.224]) box(roof, oak, 0, 0.048, z, 0.596, 0.03, 0.028);
  }
  box(house, gold, 0, 1.458, 0, 0.085, 0.045, 0.956);
  const stack = group(house, 0.31, 1.37, -0.228);
  disc(stack, shadow, 0, 0.207, 0, 0.102, 0.485);
  disc(stack, vermilion, 0, 0.293, 0, 0.11, 0.138);
  disc(stack, gold, 0, 0.424, 0, 0.125, 0.049);
  point(stack, shadow, 0, 0.478, 0, 0.156, 0.119);
}

function crabPot(boat: Group, x: number, z: number) {
  const pot = group(boat, x, 0.374, z);
  pot.name = 'crab-pot';
  pot.rotation.y = Math.PI / 2;
  box(pot, shadow, 0, 0, 0, 0.379, 0.054, 0.451);
  for (let i = -4; i <= 4; i++) {
    const a = i * Math.PI / 9;
    box(pot, '#d89148', 0.17 * Math.sin(a), 0.206 * Math.cos(a), 0, 0.048, 0.026, 0.44).rotation.z = -a;
  }
  for (const end of [-1, 1]) {
    const arch = (i: number) => v(0.184 * Math.cos(i * Math.PI / 8), 0.219 * Math.sin(i * Math.PI / 8), end * 0.18);
    for (let i = 0; i < 8; i++) spar(pot, shadow, arch(i), arch(i + 1), 0.019);
    for (let i = 1; i < 8; i++) spar(pot, hemp, arch(i), v(0, 0.034, end * 0.099), 0.009);
  }
}

function purseNet() {
  const net = new BoatSurface();
  const at = (a: number, t: number, scale: number) => {
    const radius = scale * (0.092 + 0.925 * Math.sin(Math.PI * t ** 0.72));
    return v(0.147 * radius * Math.cos(a), t * 0.888, 0.302 * radius * Math.sin(a));
  };
  net.grid('#36726d', 12, 10, (u, t) => at(u * tau, t, 0.93), true);
  for (const dir of [-1, 1]) for (let i = 0; i < 8; i++)
    net.grid(hemp, 1, 10, (u, t) => at((i + dir * t * 5 + 0.15 * u) * tau / 8, t, 1), true);
  return net.finish();
}
const netting = purseNet();

export function trawler(boat: Group, accent: string, furled: boolean) {
  pilothouse(boat, accent, furled);
  crabPot(boat, -0.154, -0.233);
  crabPot(boat, 0.322, -0.233);
  const rig = group(boat, -0.43, 0, 0.1);
  rig.name = 'trawl-rig';
  spar(rig, oak, v(0, 0.346), v(0, 3.22), 0.051).name = 'mast';
  ball(rig, gold, 0, 3.22, 0, 0.077);
  for (const y of [0.437, 0.547, 2.464, 2.566, 3.16])
    disc(rig, y < 1 ? shadow : gold, 0, y, 0, 0.066, 0.05);
  spar(rig, hemp, v(0, 2.505), v(-0.128, 1.334, -1.331), 0.013);
  const heel = v(-0.575, 0.353, -0.381), block = v(-0.817, 2.32, 1.042);
  spar(boat, oak, heel, block, 0.048);
  for (const t of [0.072, 0.158, 0.888, 0.94])
    spar(boat, gold, heel.clone().lerp(block, t), heel.clone().lerp(block, t + 0.022), 0.057);
  spar(boat, hemp, v(-0.43, 2.512, 0.1), block, 0.015);
  spar(boat, hemp, v(-0.777, 0.45, -0.458), block, 0.012);
  const bag = group(boat, block.x, furled ? 0.294 : 1.116, block.z);
  bag.name = 'trawl-net';
  shape(bag, netting, painted, 0, 0, 0);
  for (let i = 0; i < 8; i++) {
    const a = tau * i / 8;
    ball(bag, i % 2 ? cream : vermilion, 0.108 * Math.cos(a), 0.621, 0.22 * Math.sin(a), 0.056);
  }
  disc(bag, gold, 0, 0.878, 0, 0.05, 0.071);
  ball(bag, oak, 0, 0.012, 0, 0.041);
  disc(boat, shadow, block.x, block.y, block.z, 0.095, 0.078).rotation.z = Math.PI / 2;
  disc(boat, gold, block.x, block.y, block.z, 0.054, 0.097).rotation.z = Math.PI / 2;
  for (const offset of [-0.044, 0.044])
    spar(boat, hemp, block.clone().add(v(0, 0, offset)), bag.position.clone().add(v(0, 0.902, 0)), 0.014);
  return v(-0.43, 3.22, 0.1);
}
