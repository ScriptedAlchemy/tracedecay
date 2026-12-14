import type { Object3D } from 'three';

export * from '../../src/workspaces/agents/squad/village/models.ts';

// The preview bundle defers destructive batching until the user has chosen a subtree.
export function batch(root: Object3D) {
  root.userData.previewBatch = true;
}
