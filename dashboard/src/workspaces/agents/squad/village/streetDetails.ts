import * as T from 'three';
import { paper } from './paint.ts';
import { springKeeper } from './springCast.ts';

export function lamplight(town: T.Group, shop: T.Group | undefined, unit: number) {
  const fixtures: T.Object3D[] = [];
  town.traverse((node) => {
    if (node.name === 'lantern' || node.name === 'lantern-post') fixtures.push(node);
  });
  if (!fixtures.length && !shop) return;
  const { c, finish } = paper(96, 96, 4);
  const halo = c.createRadialGradient(48, 48, 0, 48, 48, 48);
  halo.addColorStop(0, '#fff4bfef');
  halo.addColorStop(0.23, '#ffb432a0');
  halo.addColorStop(0.5, '#ff651336');
  halo.addColorStop(1, '#ff5c0600');
  c.fillStyle = halo;
  c.fillRect(0, 0, 96, 96);
  const material = new T.SpriteMaterial({ map: finish(0), blending: T.AdditiveBlending, depthWrite: false, opacity: 0.76 });
  for (const fixture of fixtures) {
    const glow = new T.Sprite(material);
    const post = fixture.name === 'lantern-post';
    glow.position.set(0, post ? 0.78 : 0, post ? 0 : 0.26);
    glow.scale.setScalar(post ? 1.1 : 0.86);
    fixture.add(glow);
  }
  if (!fixtures.length) {
    material.map?.dispose();
    material.dispose();
  }
  if (shop) {
    const warm = new T.PointLight(0xffb34c, 1.36, 2.5 * unit);
    warm.position.set(-0.32, 1.26, 0.86);
    shop.add(warm);
  }
}

export function shopkeeper(shop: T.Group, kind: 'fox' | 'rabbit', porch = false) {
  const actor = springKeeper(shop, kind);
  if (kind === 'fox') {
    if (porch) actor.position.set(-0.36, 0.024, -0.155);
    else actor.position.set(-0.36, 0, 0.022);
    actor.scale.setScalar(1.15);
  } else {
    if (porch) actor.position.set(1.19, 0.145, 0.42);
    else actor.position.set(0.65, 0, 0.2);
    actor.scale.setScalar(0.93);
    actor.rotation.y = -0.3;
  }
  return { actor, height: 1.04 };
}

export function footShadow(actor: T.Group, unit: number) {
  const { c, finish } = paper(64, 64, 3);
  const fade = c.createRadialGradient(32, 32, 1, 32, 32, 32);
  fade.addColorStop(0, '#25142798');
  fade.addColorStop(1, '#32172800');
  c.fillStyle = fade;
  c.fillRect(0, 0, 64, 64);
  const shadow = new T.Mesh(new T.PlaneGeometry(0.94, 0.84),
    new T.MeshBasicMaterial({ map: finish(0), transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  const size = unit / actor.scale.x;
  shadow.scale.set(size, 0.7 * size, 1);
  shadow.position.y = 0.012 * size;
  actor.add(shadow);
}
