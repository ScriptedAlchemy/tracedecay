/**
 * Adds `window.residents()`, which reads from the drawn Three.js scene what its last frame showed of each thread.
 * Runs in the page, before the world is drawn: with `page.evaluate` or `page.addInitScript`.
 */
export function watchResidents() {
  let scene, lens;
  window.__THREE_DEVTOOLS__ = new EventTarget();
  window.__THREE_DEVTOOLS__.addEventListener('observe', ({ detail }) => {
    if (!detail.isScene) return;
    const drawn = detail.onAfterRender;
    detail.onAfterRender = function (renderer, world, camera) {
      drawn.call(this, renderer, world, camera);
      if (camera.isPerspectiveCamera && renderer.domElement.isConnected) { scene = detail; lens = camera; }
    };
  });
  window.residents = () => {
    const found = {};
    scene?.traverse(part => {
      const { threadId, visit } = part.userData;
      if (threadId && visit && part.visible) found[threadId] = { props: part.children.filter(child => child.name.startsWith('work-')).map(child => child.name),
        clipboard: part.children.some(child => child.name === 'task' && child.visible), file: visit.path, at: part.position.toArray(),
        distance: part.position.distanceTo(lens.position),
        head: part.position.clone().setY(part.position.y + .8).project(lens).toArray() };
    });
    return found;
  };
  window.signs = () => scene?.getObjectsByProperty('name', 'search-sign').length ?? 0;
}
