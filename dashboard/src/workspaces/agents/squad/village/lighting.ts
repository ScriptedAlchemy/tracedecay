import * as T from 'three';

let environment: T.CubeTexture | undefined;

// A tiny shared sky probe gives glass, brass and water a reflected horizon. It
// is independent of the scene camera and needs neither capture passes nor RAF.
function skyProbe() {
  if (environment) return environment;
  const side = 32, sky = new T.Color('#9dc8ec'), horizon = new T.Color('#eee9d2');
  const earth = new T.Color('#677951'), sunlight = new T.Color('#ffe8bb');
  const sun = new T.Vector3(-0.5, 0.76, 0.41).normalize(), ray = new T.Vector3(), tone = new T.Color();
  const faces = Array.from({ length: 6 }, (_, face) => {
    const data = new Uint8Array(side * side * 4);
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const u = 2 * (x + 0.5) / side - 1, v = 2 * (y + 0.5) / side - 1;
      ray.set(...([
        [1, -v, -u], [-1, -v, u], [u, 1, v], [u, -1, -v], [u, -v, 1], [-u, -v, -1],
      ][face]! as [number, number, number])).normalize();
      tone.copy(horizon).lerp(ray.y >= 0 ? sky : earth, Math.abs(ray.y) ** 0.55);
      tone.lerp(sunlight, Math.max(0, ray.dot(sun)) ** 48 * 0.8).convertLinearToSRGB();
      const at = (y * side + x) * 4;
      data[at] = Math.round(tone.r * 255); data[at + 1] = Math.round(tone.g * 255);
      data[at + 2] = Math.round(tone.b * 255); data[at + 3] = 255;
    }
    return new T.DataTexture(data, side, side);
  });
  environment = new T.CubeTexture(faces);
  environment.name = 'bramblewick-afternoon-reflection';
  environment.colorSpace = T.SRGBColorSpace;
  environment.needsUpdate = true;
  return environment;
}

/** Warm afternoon light with cool sky fill, shared by every world projection. */
export function daylight(scene: T.Scene) {
  const sun = new T.DirectionalLight(0xffdfb0, 2.9);
  sun.castShadow = true;
  const sky = new T.HemisphereLight(0xc4dff5, 0x646347, 1.02);
  const bounce = new T.DirectionalLight(0xa8c9ea, 0.42);
  bounce.position.set(12, 7, -18);
  scene.environment = skyProbe();
  scene.environmentIntensity = 0.32;
  scene.add(sun, sun.target, sky, bounce);
  return sun;
}
