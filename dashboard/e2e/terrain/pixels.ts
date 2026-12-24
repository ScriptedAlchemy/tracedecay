import * as T from 'three';

export type Pixel = { x: number; y: number };
export type View = { renderer: T.WebGLRenderer; scene: T.Scene; camera: T.PerspectiveCamera };

// Write the world position of the nearest surface into each pixel.
const position = new T.ShaderMaterial({
  blending: T.NoBlending,
  vertexShader: `
    varying vec3 world;
    void main() {
      vec4 at = vec4(position, 1.);
      #ifdef USE_INSTANCING
        at = instanceMatrix * at;
      #endif
      at = modelMatrix * at;
      world = at.xyz;
      gl_Position = projectionMatrix * viewMatrix * at;
    }`,
  fragmentShader: `
    varying vec3 world;
    void main() { gl_FragColor = vec4(world, 1.); }`,
});

/** The world position under every pixel of a view, as the GPU rasterizes it. */
export function rasterize({ renderer, scene, camera }: View, layer: number) {
  const { width, height } = renderer.domElement;
  const lens = camera.clone();
  lens.layers.set(layer);
  const target = new T.WebGLRenderTarget(width, height, {
    type: T.FloatType, minFilter: T.NearestFilter, magFilter: T.NearestFilter,
  });
  const { background, overrideMaterial } = scene;
  const color = renderer.getClearColor(new T.Color()), alpha = renderer.getClearAlpha();
  const texels = new Float32Array(width * height * 4);
  try {
    scene.background = null;
    scene.overrideMaterial = position;
    renderer.setClearColor(0, 0);
    renderer.setRenderTarget(target);
    renderer.render(scene, lens);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, texels);
  } finally {
    renderer.setRenderTarget(null);
    renderer.setClearColor(color, alpha);
    Object.assign(scene, { background, overrideMaterial });
    target.dispose();
  }
  return {
    width, height, lens, scene,
    at({ x, y }: Pixel) {
      if (x < 0 || y < 0 || x >= width || y >= height) return;
      const i = ((height - 1 - y) * width + x) * 4;
      return texels[i + 3] ? new T.Vector3(texels[i], texels[i + 1], texels[i + 2]) : undefined;
    },
  };
}
export type Drawn = ReturnType<typeof rasterize>;

export function rayAt({ width, height, lens }: Drawn, { x, y }: Pixel) {
  const ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2((x + .5) * 2 / width - 1, 1 - (y + .5) * 2 / height), lens);
  ray.layers.mask = lens.layers.mask;
  return ray;
}

/** Compare the rasterized ground with the ground the pointer picks. */
export function compare(ground: Drawn, columns = 32, rows = 20) {
  let samples = 0, covered = 0, mismatched = 0, worst = 0;
  const visible = (part: T.Object3D | null): boolean => !part || part.visible && visible(part.parent);
  for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) {
    const pixel = { x: Math.floor((i + .5) * ground.width / columns), y: Math.floor((j + .5) * ground.height / rows) };
    const gpu = ground.at(pixel);
    const cpu = rayAt(ground, pixel).intersectObjects(ground.scene.children).find(hit => visible(hit.object))?.point;
    samples++;
    if (gpu) covered++;
    const gap = gpu && cpu ? gpu.distanceTo(cpu) : gpu || cpu ? Infinity : 0;
    if (gap > .05) mismatched++;
    else worst = Math.max(worst, gap);
  }
  return { samples, covered, mismatched, worst };
}
