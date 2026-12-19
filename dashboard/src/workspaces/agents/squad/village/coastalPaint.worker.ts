import { paintPaving, paintSky } from './coastalTexturePaint.ts';

export type CoastalPaintReply = { sky: ImageBitmap; paving: ImageBitmap };

self.onmessage = ({ data: seed }: MessageEvent<number>) => {
  const skyCanvas = new OffscreenCanvas(1, 1);
  const pavingCanvas = new OffscreenCanvas(1, 1);
  paintSky(skyCanvas);
  paintPaving(seed, pavingCanvas);
  const sky = skyCanvas.transferToImageBitmap();
  const paving = pavingCanvas.transferToImageBitmap();
  self.postMessage({ sky, paving } satisfies CoastalPaintReply, { transfer: [sky, paving] });
};
