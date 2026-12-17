import {
  Box3, DirectionalLight, HemisphereLight, Mesh, OrthographicCamera, PMREMGenerator,
  Scene, Texture, Vector3, WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

// Isolated model previews for Blender's asset browser. No terrain or UI.
function studio() {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  renderer.setSize(320, 320);
  const stage = new Scene();
  const room = new RoomEnvironment();
  const pmrem = new PMREMGenerator(renderer);
  stage.environment = pmrem.fromScene(room).texture;
  stage.environmentIntensity = .72;
  room.dispose();
  pmrem.dispose();
  const sun = new DirectionalLight(0xffedd3, 2.1);
  sun.position.set(2, 5, 4);
  stage.add(sun, new HemisphereLight(0xfff9ee, 0xe8d6c2, .85));
  const camera = new OrthographicCamera(-1, 1, 1, -1, .001, 100);
  return { renderer, stage, camera };
}

let setup: ReturnType<typeof studio> | undefined;
interface Preview {
  bytes: string;
  roots?: string[];
  root?: string;
  view?: [number, number, number];
}

export async function thumbnail({ bytes, roots, root, view = [.62, .62, 1.25] }: Preview) {
  const { renderer, stage, camera } = setup ??= studio();
  const buffer = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
  const { scene } = await new GLTFLoader().parseAsync(buffer.buffer, '');
  // Runtime variants share an origin. Separate them on the contact sheet.
  if (root) {
    const variant = scene.getObjectByName(root);
    if (!variant) throw new Error('Missing variant ' + root);
    scene.clear().add(variant);
  } else if (roots) {
    const width = Math.max(...scene.children.map(child => new Box3().setFromObject(child).getSize(new Vector3()).x));
    for (const [i, name] of roots.entries()) {
      const part = scene.getObjectByName(name);
      if (!part) throw new Error('Missing variant ' + name);
      part.position.set(i % 3 * width * 1.08, 0, -Math.floor(i / 3) * width * 1.42);
    }
  }
  stage.add(scene);
  const bounds = new Box3().setFromObject(scene, true);
  if (bounds.isEmpty()) throw new Error('Cannot preview empty geometry');
  const center = bounds.getCenter(new Vector3());
  const radius = bounds.getSize(new Vector3()).length();
  camera.position.set(...view).normalize().multiplyScalar(radius * 1.5).add(center);
  camera.lookAt(center);
  camera.updateMatrixWorld();
  const size = bounds.applyMatrix4(camera.matrixWorldInverse).getSize(new Vector3());
  camera.zoom = 1.9 / Math.max(size.x, size.y);
  camera.far = radius * 3;
  camera.updateProjectionMatrix();
  renderer.render(stage, camera);
  const png = renderer.domElement.toDataURL().split(',')[1];
  stage.remove(scene);
  scene.traverse(mesh => {
    if (!(mesh instanceof Mesh)) return;
    mesh.geometry.dispose();
    for (const material of [mesh.material].flat()) {
      for (const value of Object.values(material)) if (value instanceof Texture) value.dispose();
      material.dispose();
    }
  });
  return png;
}
