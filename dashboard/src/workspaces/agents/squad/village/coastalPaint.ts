import * as T from 'three';
import { paintPaving, paintSky } from './coastalTexturePaint.ts';
import type { CoastalPaintReply } from './coastalPaint.worker.ts';

function copyPaint(bitmap: ImageBitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not mount Bramblewick paint');
  // Sky and paving are opaque. Keep the original sRGB canvas upload path,
  // including Three's vertical flip and mipmap generation.
  context.drawImage(bitmap, 0, 0);
  return canvas;
}

export function coastalPaint(seed: number, wake: () => void) {
  let worker: Worker | undefined;
  if (typeof Worker === 'function' && typeof OffscreenCanvas === 'function') {
    try {
      worker = new Worker(new URL('./coastalPaint.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      // An embedded host can prohibit workers. Use the same paint recipes.
    }
  }

  let ready = !worker;
  type PaintCanvas = HTMLCanvasElement | OffscreenCanvas;
  const blank = () => new T.CanvasTexture<PaintCanvas>(document.createElement('canvas'));
  const sky = worker ? blank() : paintSky();
  const pavers = worker ? blank() : paintPaving(seed);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.colorSpace = pavers.colorSpace = T.SRGBColorSpace;
  pavers.wrapS = pavers.wrapT = T.RepeatWrapping;
  pavers.anisotropy = 8;
  pavers.repeat.set(5, 8);
  const paving = new T.MeshLambertMaterial({ map: pavers });

  function stop() {
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = undefined;
  }
  function complete(skyImage: PaintCanvas, pavingImage: PaintCanvas) {
    sky.image = skyImage;
    pavers.image = pavingImage;
    sky.needsUpdate = pavers.needsUpdate = true;
    ready = true;
    wake();
  }
  if (worker) {
    const useLocalPaint = () => {
      stop();
      complete(paintSky().image, paintPaving(seed).image);
    };
    worker.onerror = worker.onmessageerror = useLocalPaint;
    worker.onmessage = ({ data }: MessageEvent<CoastalPaintReply>) => {
      stop();
      try {
        complete(copyPaint(data.sky), copyPaint(data.paving));
      } finally {
        data.sky.close();
        data.paving.close();
      }
    };
    worker.postMessage(seed);
  }

  return { sky, paving, get ready() { return ready; }, stop };
}
