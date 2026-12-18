/**
 * The canvas hands its painter an abort signal and lets only the newest layout
 * request write: a superseded result is dropped, an unmount aborts the request
 * and the selection a reader holds is untouched by a layout completing.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CortexSceneCanvas } from './CortexSceneCanvas.tsx';
import { sceneFromSlice, type CortexPainter } from './cortexScene.ts';
import type { GraphNodeV1 } from '../../contracts/generated.ts';

interface FakeLayout {
  readonly tag: string;
}

interface Request {
  scene: unknown;
  signal: AbortSignal | undefined;
  resolve: (layout: FakeLayout) => void;
  reject: (reason: Error) => void;
  settled: Promise<FakeLayout>;
}

function fakePainter() {
  const requests: Request[] = [];
  const painter: CortexPainter<FakeLayout> = {
    name: 'fake',
    fitPad: 0,
    layout: (scene, _box, signal) => {
      let resolve!: (layout: FakeLayout) => void;
      let reject!: (reason: Error) => void;
      const settled = new Promise<FakeLayout>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      requests.push({ scene, signal, resolve, reject, settled });
      return settled;
    },
    bounds: () => ({ x0: 0, y0: 0, x1: 100, y1: 100 }),
    position: () => ({ x: 50, y: 50 }),
    hitRadius: () => 5,
    draw: vi.fn(),
  };
  return { painter, requests };
}

function sceneOf(...ids: string[]) {
  return sceneFromSlice(
    ids.map((id) => ({ id, kind: 'function', name: id, file_path: 'src/x.rs', degree: 1 }) as GraphNodeV1),
    [],
  );
}

function renderCanvas(
  props: { scene: ReturnType<typeof sceneOf>; painter: CortexPainter<FakeLayout>; selectedId?: string | null },
) {
  const noop = () => {};
  return (
    <CortexSceneCanvas
      scene={props.scene}
      painter={props.painter}
      selectedId={props.selectedId ?? null}
      inspectedId={null}
      onSelect={noop}
      onInspect={noop}
      ariaLabel="test field"
    />
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mockCanvas() {
  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  vi.spyOn<{ getContext(type: string): RenderingContext | null }, 'getContext'>(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    context as unknown as RenderingContext,
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0, y: 0, left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400, toJSON: () => ({}),
  } as DOMRect);
}

function controlFrames() {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    const id = ++nextFrame;
    frames.set(id, callback);
    return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
  const flush = () => {
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) act(() => callback(performance.now()));
  };
  return { frames, flush };
}

describe('layout requests from the canvas', () => {
  it('drops a superseded layout that finishes after its replacement', async () => {
    mockCanvas();
    const { flush } = controlFrames();
    const { painter, requests } = fakePainter();
    const first = sceneOf('a');
    const second = sceneOf('a', 'b');
    const view = render(renderCanvas({ scene: first, painter }));
    await waitFor(() => expect(requests).toHaveLength(1));
    view.rerender(renderCanvas({ scene: second, painter }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0]!.signal!.aborted).toBe(true);
    expect(requests[1]!.signal!.aborted).toBe(false);

    await act(async () => {
      requests[1]!.resolve({ tag: 'second' });
      await requests[1]!.settled;
    });
    expect(screen.getByRole('group', { name: /test field/ }).getAttribute('data-layout')).toBe('ready');
    flush();
    expect(painter.draw).toHaveBeenCalled();
    await act(async () => {
      requests[0]!.resolve({ tag: 'first' });
      await requests[0]!.settled;
    });
    flush();

    const drawn = vi.mocked(painter.draw).mock.calls.map((call) => call[0].tag);
    expect(new Set(drawn)).toEqual(new Set(['second']));

    // Historical draws alone can miss stale state that the paint guard refuses.
    // A selection change must still produce a fresh draw of the current layout.
    vi.mocked(painter.draw).mockClear();
    view.rerender(renderCanvas({ scene: second, painter, selectedId: 'b' }));
    flush();
    expect(painter.draw).toHaveBeenCalled();
    for (const [layout, scene, frame] of vi.mocked(painter.draw).mock.calls) {
      expect(layout.tag).toBe('second');
      expect(scene).toBe(second);
      expect(frame.selected).toBe('b');
    }
    expect(requests).toHaveLength(2);
    view.unmount();
  });

  it('aborts the pending request on unmount', async () => {
    mockCanvas();
    const { painter, requests } = fakePainter();
    const view = render(renderCanvas({ scene: sceneOf('a'), painter }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]!.signal!.aborted).toBe(false);
    view.unmount();
    expect(requests[0]!.signal!.aborted).toBe(true);
    await act(async () => {
      requests[0]!.resolve({ tag: 'late' });
      await requests[0]!.settled;
    });
    expect(painter.draw).not.toHaveBeenCalled();
  });

  it('keeps resize and wheel zoom working after a failed layout is replaced by another view', async () => {
    mockCanvas();
    const { flush } = controlFrames();
    let resize = () => {};
    vi.stubGlobal('ResizeObserver', class {
      target: Element | null = null;
      constructor(callback: ResizeObserverCallback) {
        resize = () => {
          if (this.target?.isConnected) callback([], this as unknown as ResizeObserver);
        };
      }
      observe(target: Element) { this.target = target; }
      disconnect() { this.target = null; }
    });
    const failed = fakePainter();
    const recovered = fakePainter();
    const scene = sceneOf('a', 'b');
    const view = render(renderCanvas({ scene, painter: failed.painter }));
    await waitFor(() => expect(failed.requests).toHaveLength(1));
    await act(async () => {
      failed.requests[0]!.reject(new Error('worker unavailable'));
      await failed.requests[0]!.settled.catch(() => {});
    });
    expect(screen.getByText(/worker unavailable/)).toBeTruthy();
    view.rerender(renderCanvas({ scene, painter: recovered.painter }));
    await waitFor(() => expect(recovered.requests).toHaveLength(1));
    await act(async () => {
      recovered.requests[0]!.resolve({ tag: 'recovered' });
      await recovered.requests[0]!.settled;
    });
    flush();
    expect(screen.queryByText(/worker unavailable/)).toBeNull();

    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, toJSON: () => ({}),
    } as DOMRect);
    act(resize);
    flush();
    const resized = vi.mocked(recovered.painter.draw).mock.calls.at(-1)![2];
    expect([resized.width, resized.height]).toEqual([400, 300]);
    fireEvent.wheel(screen.getByRole('group', { name: /test field/ }), {
      deltaY: -100, clientX: 200, clientY: 150,
    });
    flush();
    const zoomed = vi.mocked(recovered.painter.draw).mock.calls.at(-1)![2];
    expect(zoomed.camera.k).toBeGreaterThan(resized.camera.k);
    expect(screen.getByLabelText('zoom 116 percent of fit')).toBeTruthy();
    view.unmount();
  });

  it('keeps the pinned symbol, and the list notice, while the layout is pending and after it lands', async () => {
    mockCanvas();
    const { painter, requests } = fakePainter();
    const scene = sceneOf('a', 'b');
    const view = render(renderCanvas({ scene, painter, selectedId: 'b' }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(screen.getByRole('status').textContent).toMatch(/symbol list remains available/);
    expect(painter.draw).not.toHaveBeenCalled();

    await act(async () => {
      requests[0]!.resolve({ tag: 'only' });
      await requests[0]!.settled;
    });
    await waitFor(() => expect(painter.draw).toHaveBeenCalled());
    const [layout, drawnScene, frame] = vi.mocked(painter.draw).mock.calls.at(-1)!;
    expect(layout.tag).toBe('only');
    expect(drawnScene).toBe(scene);
    expect(frame.selected).toBe('b');
    expect([...drawnScene.byId.keys()]).toEqual(['a', 'b']);
    expect(requests).toHaveLength(1);

    view.rerender(renderCanvas({ scene, painter, selectedId: 'a' }));
    await waitFor(() => expect(vi.mocked(painter.draw).mock.calls.at(-1)![2].selected).toBe('a'));
    expect(requests).toHaveLength(1);
  });

  it('drops three out-of-order completions without letting older layouts replace the winner', async () => {
    mockCanvas();
    const { flush } = controlFrames();
    const { painter, requests } = fakePainter();
    const first = sceneOf('a');
    const second = sceneOf('a', 'b');
    const third = sceneOf('a', 'b', 'c');
    const view = render(renderCanvas({ scene: first, painter }));
    await waitFor(() => expect(requests).toHaveLength(1));
    view.rerender(renderCanvas({ scene: second, painter }));
    await waitFor(() => expect(requests).toHaveLength(2));
    view.rerender(renderCanvas({ scene: third, painter }));
    await waitFor(() => expect(requests).toHaveLength(3));

    expect(requests[0]!.signal!.aborted).toBe(true);
    expect(requests[1]!.signal!.aborted).toBe(true);
    await act(async () => {
      requests[2]!.resolve({ tag: 'third' });
      await requests[2]!.settled;
    });
    flush();
    expect(painter.draw).toHaveBeenCalled();
    await act(async () => {
      requests[1]!.resolve({ tag: 'obsolete' });
      await requests[1]!.settled;
    });
    flush();
    const obsoleteError = new Error('older layout failed');
    await act(async () => {
      requests[0]!.reject(obsoleteError);
      await expect(requests[0]!.settled).rejects.toBe(obsoleteError);
    });
    flush();
    expect(screen.getByRole('group', { name: /test field/ }).getAttribute('data-layout')).toBe('ready');
    expect(screen.queryByText(obsoleteError.message, { exact: false })).toBeNull();
    for (const [layout, scene] of vi.mocked(painter.draw).mock.calls) {
      expect(layout.tag).toBe('third');
      expect(scene).toBe(third);
    }
    vi.mocked(painter.draw).mockClear();
    view.rerender(renderCanvas({ scene: third, painter, selectedId: 'c' }));
    flush();
    expect(painter.draw).toHaveBeenCalled();
    for (const [layout, scene, frame] of vi.mocked(painter.draw).mock.calls) {
      expect(layout.tag).toBe('third');
      expect(scene).toBe(third);
      expect(frame.selected).toBe('c');
    }
    expect(requests).toHaveLength(3);
    view.unmount();
  });

  it.each(['resolution', 'rejection'] as const)(
    'cancels queued frames on unmount and does not requeue a late %s',
    async (settlement) => {
      mockCanvas();
      const { frames, flush } = controlFrames();
      const { painter, requests } = fakePainter();
      const view = render(renderCanvas({ scene: sceneOf('a'), painter }));
      await waitFor(() => expect(requests).toHaveLength(1));
      const request = requests[0]!;
      expect(request.signal!.aborted).toBe(false);
      expect(frames.size).toBeGreaterThan(0);
      view.unmount();
      expect(request.signal!.aborted).toBe(true);
      expect(frames.size).toBe(0);
      const frameRequests = vi.mocked(window.requestAnimationFrame).mock.calls.length;

      await act(async () => {
        if (settlement === 'resolution') {
          request.resolve({ tag: 'too late' });
          await request.settled;
        } else {
          const error = new Error('layout rejected after unmount');
          request.reject(error);
          // Handle only the fixture's promise; Vitest still observes unhandled
          // errors from the component's separate completion chain.
          await expect(request.settled).rejects.toBe(error);
        }
      });
      expect(window.requestAnimationFrame).toHaveBeenCalledTimes(frameRequests);
      expect(frames.size).toBe(0);
      flush();
      expect(frames.size).toBe(0);
      expect(painter.draw).not.toHaveBeenCalled();
    },
  );

  it('never mixes a queued old painter with a new scene and layout', async () => {
    mockCanvas();
    const { frames, flush } = controlFrames();

    const first = fakePainter();
    const second = fakePainter();
    const firstScene = sceneOf('first');
    const secondScene = sceneOf('second');
    const view = render(renderCanvas({ scene: firstScene, painter: first.painter }));
    await waitFor(() => expect(first.requests).toHaveLength(1));
    await act(async () => {
      first.requests[0]!.resolve({ tag: 'first' });
      await first.requests[0]!.settled;
    });
    await waitFor(() => expect(frames.size).toBeGreaterThan(0));
    const deferredOldFrame = [...frames.values()][0]!;

    view.rerender(renderCanvas({ scene: secondScene, painter: second.painter }));
    await waitFor(() => expect(second.requests).toHaveLength(1));
    await act(async () => {
      second.requests[0]!.resolve({ tag: 'second' });
      await second.requests[0]!.settled;
    });
    expect(screen.getByRole('group', { name: /test field/ }).getAttribute('data-layout')).toBe('ready');

    // Simulate a previously queued frame firing after scene B committed.
    // The old frame may dispatch B or no-op, but must never draw A with B's layout.
    act(() => deferredOldFrame(performance.now()));
    expect(first.painter.draw).not.toHaveBeenCalled();
    flush();
    expect(second.painter.draw).toHaveBeenCalled();
    for (const [layout, scene] of vi.mocked(second.painter.draw).mock.calls) {
      expect(layout.tag).toBe('second');
      expect(scene).toBe(secondScene);
    }
    view.unmount();
  });

});
