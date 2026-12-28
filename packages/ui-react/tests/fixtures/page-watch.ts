/** Page side: what a picture test opens and leaves open, and code put before a worker's own. */

/** Runs `code` in every later worker before the worker's own script. */
export function startWorkersWith(code: string) {
  const createUrl = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (source) =>
    createUrl(new Blob([code, "\n", source as Blob], { type: "text/javascript" }));
}

/** Counts what the code under test opens on this page. Call it after the test photos exist. */
export function watch() {
  const bitmaps = new Set<ImageBitmap>();
  const urls = new Set<string>();
  const workers = new Set<Worker>();
  const total = { bitmaps: 0, urls: 0, workers: 0, canvases: 0 };
  let mostWorkers = 0;

  const decode = globalThis.createImageBitmap.bind(globalThis) as (
    ...request: unknown[]
  ) => Promise<ImageBitmap>;
  globalThis.createImageBitmap = (async (...request: unknown[]) => {
    const bitmap = await decode(...request);
    total.bitmaps++;
    bitmaps.add(bitmap);
    const close = bitmap.close.bind(bitmap);
    bitmap.close = () => {
      bitmaps.delete(bitmap);
      close();
    };
    return bitmap;
  }) as typeof createImageBitmap;

  const createUrl = URL.createObjectURL.bind(URL);
  const revokeUrl = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (source) => {
    const url = createUrl(source);
    total.urls++;
    urls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    urls.delete(url);
    revokeUrl(url);
  };

  globalThis.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      total.workers++;
      workers.add(this);
      mostWorkers = Math.max(mostWorkers, workers.size);
    }
    override terminate() {
      workers.delete(this);
      super.terminate();
    }
  };

  const createElement = document.createElement.bind(document);
  document.createElement = ((name: string) => {
    if (name === "canvas") total.canvases++;
    return createElement(name);
  }) as typeof document.createElement;
  if (globalThis.OffscreenCanvas)
    globalThis.OffscreenCanvas = class extends OffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        total.canvases++;
      }
    };

  return () => ({
    open: { bitmaps: bitmaps.size, urls: urls.size, workers: workers.size },
    total: { ...total },
    mostWorkers,
  });
}
