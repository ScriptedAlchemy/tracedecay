const prefix = 'tracedecay.world.still:';
const copyEveryMs = 2000, stillWidth = 640;

/**
 * A picture of the world's last frame, kept under its canvas. The canvas goes blank while its buffer is resized and
 * before its first frame, and the picture shows through instead of the dark behind it. The browser's session keeps
 * the latest one for each place, so a reload opens on where the person last stood.
 * The picture is an image, never a second canvas: the world has one canvas, and everything that looks for it finds one.
 * Until this visit draws a frame, the session's picture shows. After that the stylesheet shows the copy only while the
 * canvas is hidden, so it never stands around a view that fills part of the canvas, such as a room's.
 */
export function worldStill(canvas: HTMLCanvasElement, place: string) {
  const doc = canvas.ownerDocument, view = doc.defaultView;
  const still = doc.createElement('img');
  still.className = 'td-town-still';
  still.alt = '';
  still.setAttribute('aria-hidden', 'true');
  still.decoding = 'async';
  still.draggable = false;
  canvas.before(still);
  const copy = doc.createElement('canvas');
  const key = prefix + place;
  // The first frame is always copied, however young the page is.
  let copied = -copyEveryMs, closed = false;
  function storage() {
    try {
      return view?.sessionStorage;
    } catch {
      // A browser can refuse storage. The picture then lasts only as long as the page.
      return undefined;
    }
  }
  const last = storage()?.getItem(key);
  if (last?.startsWith('data:image/jpeg;base64,')) still.src = last;
  else still.hidden = true;
  return {
    /** Copies the frame that was just drawn, at most once in two seconds. Only then can its pixels be read. */
    keep() {
      const now = performance.now();
      if (closed || now - copied < copyEveryMs || !canvas.width || !canvas.height) return;
      copied = now;
      try {
        const pen = copy.getContext('2d');
        if (!pen) return;
        copy.width = Math.min(stillWidth, canvas.width);
        copy.height = Math.max(1, Math.round(copy.width * canvas.height / canvas.width));
        pen.drawImage(canvas, 0, 0, copy.width, copy.height);
        const picture = copy.toDataURL('image/jpeg', .6);
        still.src = picture;
        still.hidden = false;
        // From here on the canvas has frames of its own, and the picture is only for when it is blank.
        still.dataset.live = '';
        storage()?.setItem(key, picture);
      } catch {
        // Without a 2D canvas, or with the session's storage full, the last picture stays.
      }
    },
    close() {
      closed = true;
      still.remove();
    },
  };
}
