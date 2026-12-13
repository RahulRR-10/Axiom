import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  BlendMode,
  LineCapStyle,
  PDFDocument,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setLineCap,
  setLineJoin,
  LineJoinStyle,
  setGraphicsState,
} from "pdf-lib";

import type {
  Annotation,
  HighlightAnnotation,
  DrawAnnotation,
  ImageAnnotation,
} from "../../../../shared/types";
import type { PDFTool } from "./PDFToolbar";
import { PDFToolbar } from "./PDFToolbar";
import { FloatingActionBar, buildHighlightFromSelection } from "../FloatingActionBar";
import { AnnotationLayer } from "./AnnotationLayer";
import { v4 as uuidv4 } from 'uuid';
import { Copy, Highlighter, Send, Search as SearchIcon, Camera, ExternalLink, StickyNote } from "lucide-react";
import { NotePickerPopover } from "../NotePickerPopover";
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("../../../styles/pdf-text-layer.css");

/* ─── pdf.js setup ─────────────────────────────────────────────────────────── */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfjsLib = require("pdfjs-dist") as typeof import("pdfjs-dist");
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdf.worker.min.mjs",
  window.location.href,
).href;

const PAGE_GAP = 16;

/* ─── Rendering budgets ─────────────────────────────────────────────────────
 * A full-page canvas at 4x zoom and 2x DPR can be ~100M pixels (~475 MB).
 * Keep every canvas inside a fixed budget so Chromium never has to discard
 * the backing store or fail the allocation.  This is the same approach
 * pdf.js's own viewer uses (maxCanvasPixels / maxCanvasDim).
 */
const MAX_CANVAS_PIXELS = 12_000_000;
const MAX_CANVAS_DIM = 8192;
const MAX_OFFSCREEN_PIXELS = 8_000_000;
const MAX_RENDER_DPR = 2;
const MAX_CONCURRENT_RENDERS = 2;
/** Off-screen prefetch pages stay in the DOM so they are already painted when
 *  the viewport reaches them.  They render at preview resolution (see
 *  MAX_PREFETCH_PIXELS) and are upgraded when they become visible, so a wider
 *  window costs very little memory. */
const MAX_MOUNTED_PAGES = 8;
const MAX_MOUNTED_PAGES_ZOOMED = 4;
const PAGE_PREFETCH_NORMAL = 4;
const PAGE_PREFETCH_ZOOMED = 2;
const MAX_PREFETCH_PIXELS = 2_000_000;
const MAX_PREFETCH_DIM = 4096;
const PREFETCH_DPR = 1;

/** Full-quality device pixel ratio for a visible page. */
function getFullRenderDpr(): number {
  return Math.min(window.devicePixelRatio || 1, MAX_RENDER_DPR);
}

/** Cheap viewport check used before the IntersectionObserver has fired. */
function isElementOnScreen(el: HTMLElement | null): boolean {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.top < window.innerHeight &&
    rect.right > 0 &&
    rect.left < window.innerWidth
  );
}

/* ─── Page render generations ────────────────────────────────────────────────
 * pdf.js shares one PDFPageProxy per page.  A render that was cancelled (page
 * virtualised out during a fast scroll) must not call page.cleanup() while a
 * newer render of the same page is still using it — that is how pages end up
 * permanently blank.  Each render gets a generation token and cleanup only
 * runs when it is still the latest one. */
const pageRenderTokens = new WeakMap<PDFDocumentProxy, Map<number, number>>();

function beginPageRender(pdf: PDFDocumentProxy, pageNum: number): number {
  let tokens = pageRenderTokens.get(pdf);
  if (!tokens) {
    tokens = new Map();
    pageRenderTokens.set(pdf, tokens);
  }
  const token = (tokens.get(pageNum) ?? 0) + 1;
  tokens.set(pageNum, token);
  return token;
}

function cleanupPageIfLatest(
  pdf: PDFDocumentProxy,
  pageNum: number,
  token: number,
  page: { cleanup: () => unknown },
): void {
  const tokens = pageRenderTokens.get(pdf);
  if (tokens && tokens.get(pageNum) !== token) return;
  try {
    page.cleanup();
  } catch {
    /* page may be destroyed */
  }
}

/** Module-level: page number where a drag-selection started.
 *  Used to keep that page mounted (skip virtualisation) so the
 *  anchor DOM node stays in the document during long cross-page drags. */
let activeDragAnchorPage: number | null = null;

const shouldRenderPersistedOverlay = (annotation: Annotation) =>
  annotation.type === "sticky" || annotation.type === "textbox";

/* ─── Types ─────────────────────────────────────────────────────────────────── */
type PageMeta = { width: number; height: number };

/* ─── PDF document lifecycle ────────────────────────────────────────────────── */
function destroyPdfDoc(doc: PDFDocumentProxy | undefined): void {
  if (!doc) return;
  try { doc.destroy(); } catch { /* ignore */ }
}

/* ─── Global render queue ─────────────────────────────────────────────────────
 * Limit simultaneous page rasterisation.  Without this a fast scroll can
 * allocate several large canvases at once and push the GPU process over its
 * memory limit.  Lower priority numbers run first, so the page under the
 * viewport is rendered before prefetched neighbours.
 */
type RenderWaiter = { priority: number; grant: () => void };
let activeRenderSlots = 0;
const renderWaiters: RenderWaiter[] = [];

function drainRenderQueue(): void {
  while (activeRenderSlots < MAX_CONCURRENT_RENDERS && renderWaiters.length > 0) {
    const waiter = renderWaiters.shift();
    waiter?.grant();
  }
}

function acquireRenderSlot(priority: number): Promise<() => void> {
  return new Promise((resolve) => {
    const waiter: RenderWaiter = {
      priority,
      grant: () => {
        activeRenderSlots++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          activeRenderSlots = Math.max(0, activeRenderSlots - 1);
          drainRenderQueue();
        });
      },
    };
    renderWaiters.push(waiter);
    renderWaiters.sort((a, b) => a.priority - b.priority);
    drainRenderQueue();
  });
}

/** Clamp a requested device-pixel scale so the resulting canvas stays within
 *  our area and dimension budgets.  The canvas is still displayed at the
 *  unclamped CSS size, so text/annotations remain correctly positioned. */
function getSafeRenderScale(
  baseViewport: { width: number; height: number },
  requestedScale: number,
  maxPixels: number = MAX_CANVAS_PIXELS,
  maxDim: number = MAX_CANVAS_DIM,
): number {
  const area = Math.max(1, baseViewport.width * baseViewport.height);
  const maxAreaScale = Math.sqrt(maxPixels / area);
  const maxDimScale = maxDim / Math.max(baseViewport.width, baseViewport.height, 1);
  return Math.max(0.05, Math.min(requestedScale, maxAreaScale, maxDimScale));
}

/** Build per-page dimensions in parallel batches.  A sequential
 *  getPage() loop is a noticeable stall on 1000+ page documents. */
async function buildPageMeta(
  doc: PDFDocumentProxy,
  numPages: number,
  baseScale: number,
  fallbackMeta: PageMeta,
  isCancelled: () => boolean,
): Promise<PageMeta[] | null> {
  const metas = new Array<PageMeta>(numPages);
  const BATCH_SIZE = 8;

  for (let start = 0; start < numPages; start += BATCH_SIZE) {
    const end = Math.min(numPages, start + BATCH_SIZE);
    const batch = await Promise.all(
      Array.from({ length: end - start }, async (_, offset) => {
        const index = start + offset;
        try {
          const page = await doc.getPage(index + 1);
          const viewport = page.getViewport({ scale: baseScale });
          return {
            index,
            meta: {
              width: Math.floor(viewport.width),
              height: Math.floor(viewport.height),
            } as PageMeta,
          };
        } catch {
          return { index, meta: null as PageMeta | null };
        }
      }),
    );

    if (isCancelled()) return null;
    for (const { index, meta } of batch) {
      metas[index] = meta ?? metas[index - 1] ?? fallbackMeta;
    }
  }

  return metas;
}

type Props = {
  filePath: string;
  fileId?: string;
  vaultPath?: string | null;
  /** If set, scroll to this page after the PDF loads */
  initialPage?: number;
  /** Increment to force re-scroll to the same page */
  scrollNonce?: number;
  /** Whether this viewer's tab is currently active/visible */
  isActive?: boolean;
};

/** Callback ref that keeps a fixed-position context menu within the viewport. */
const clampMenuRef = (el: HTMLDivElement | null) => {
  if (!el) return;
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (rect.bottom > vh) el.style.top = `${Math.max(0, vh - rect.height)}px`;
  if (rect.right > vw) el.style.left = `${Math.max(0, vw - rect.width)}px`;
};

/* ─── Single page renderer ─────────────────────────────────────────────────── */
const PDFPage = React.memo(function PDFPage({
  pdf,
  pageNum,
  scale,
  cssWidth,
  cssHeight,
  activeTool,
  highlightColor,
  fileId,
  vaultPath,
  annotations,
  onAnnotationCreated,
  onAnnotationDeleted,
  onAnnotationUpdated,
  fontSize: propFontSize,
  textColor: propTextColor,
  zoom: propZoom,
  renderNonce: _renderNonce,
  currentPageRef,
  rotation = 0,
}: {
  pdf: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  cssWidth: number;
  cssHeight: number;
  activeTool: PDFTool;
  highlightColor: string;
  fileId: string;
  vaultPath: string;
  annotations: Annotation[];
  onAnnotationCreated: (ann: Annotation) => void;
  onAnnotationDeleted: (annId: string) => void;
  onAnnotationUpdated: (ann: Annotation) => void;
  fontSize: number;
  textColor: string;
  zoom: number;
  renderNonce: number;
  /** Stable ref to the viewer's current page — used only for render-queue
   *  priority, so it does not cause PDFPage re-renders when it changes. */
  currentPageRef: React.MutableRefObject<number>;
  rotation?: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [linkAnns, setLinkAnns] = useState<Array<{ rect: [number, number, number, number]; url: string; naturalHeight: number }>>([]);
  const cleanupSelectionRef = useRef<{
    mousedown: ((e: MouseEvent) => void) | null;
    mouseup: (() => void) | null;
    mousemove: ((e: MouseEvent) => void) | null;
    selectstart: ((e: Event) => void) | null;
    keydown: ((e: KeyboardEvent) => void) | null;
    dblclick: ((e: MouseEvent) => void) | null;
    div: HTMLDivElement | null;
  }>({
    mousedown: null,
    mouseup: null,
    mousemove: null,
    selectstart: null,
    keydown: null,
    dblclick: null,
    div: null,
  }).current;

  /* Visibility tracker — triggers re-render when page wrapper becomes visible
     after being hidden (e.g. tab switch, GPU bitmap discard). */
  const [visibilityTick, setVisibilityTick] = useState(0);
  const wasPageVisibleRef = useRef(false);

  /* Paint state.  Until the first successful raster the page shows a loading
     placeholder instead of a blank white sheet. */
  const [painted, setPainted] = useState(false);
  const hasPaintedRef = useRef(false);
  const renderedDprRef = useRef(0);
  const renderInFlightRef = useRef(false);
  const effectSeqRef = useRef(0);
  const renderRetryRef = useRef(0);
  const renderRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* IntersectionObserver: when the wrapper becomes visible after being hidden,
     increment visibilityTick to force the render effect to re-run and
     re-paint the canvas (GPU-backed bitmaps may have been discarded).
     Pages prefetched at preview resolution are upgraded to full resolution
     the first time they enter the viewport. */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    let repaintTimer: ReturnType<typeof setTimeout> | null = null;
    let upgradeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      if (repaintTimer) {
        clearTimeout(repaintTimer);
        repaintTimer = null;
      }
      if (upgradeTimer) {
        clearTimeout(upgradeTimer);
        upgradeTimer = null;
      }
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            if (!wasPageVisibleRef.current) {
              wasPageVisibleRef.current = true;
              if (
                hasPaintedRef.current &&
                renderedDprRef.current < getFullRenderDpr() - 0.05
              ) {
                // Painted as an off-screen preview — replace it with a
                // full-resolution raster once the page has settled in view.
                // Delaying avoids churning renders (and blank frames) while
                // the user is still scrolling through it.
                if (upgradeTimer) clearTimeout(upgradeTimer);
                upgradeTimer = setTimeout(() => {
                  upgradeTimer = null;
                  setVisibilityTick((t) => t + 1);
                }, 180);
              } else if (!hasPaintedRef.current && !renderInFlightRef.current) {
                // The page was never painted (preview render was cancelled
                // or failed while off-screen).  Nudge a repaint so it cannot
                // stay blank after scrolling into view.
                if (repaintTimer) clearTimeout(repaintTimer);
                repaintTimer = setTimeout(() => {
                  repaintTimer = null;
                  if (!hasPaintedRef.current && !renderInFlightRef.current) {
                    setVisibilityTick((t) => t + 1);
                  }
                }, 200);
              }
            } else {
              // Was previously visible, became hidden, now visible again
              setVisibilityTick((t) => t + 1);
            }
          } else {
            wasPageVisibleRef.current = false;
            clearTimers();
          }
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimers();
    };
  }, []);

  /* Track whether a size change is rotation (non-uniform) — the render effect
     uses this to decide whether to blank the canvas early or defer sizing. */
  const sizeChangeIsRotation = useRef(false);

  /* Scale existing canvas content before paint so there is no blank/flash frame
     while the async re-render is in flight (e.g. during zoom).
     For rotation (non-uniform) we signal the render effect to blank early. */
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const prevCssW = parseFloat(canvas.style.width || "0");
    const prevCssH = parseFloat(canvas.style.height || "0");
    const sx = cssWidth / prevCssW;
    const sy = cssHeight / prevCssH;
    const uniform = Math.abs(sx - sy) < 0.001;
    sizeChangeIsRotation.current = !uniform;
    if (
      uniform &&
      prevCssW > 0 &&
      prevCssH > 0 &&
      canvas.width > 0 &&
      (prevCssW !== cssWidth || prevCssH !== cssHeight)
    ) {
      canvas.style.transformOrigin = "top left";
      canvas.style.transform = `scale(${sx}, ${sy})`;
    }
  }, [cssWidth, cssHeight]);

  /* Fetch PDF link annotations for clickable URL overlays */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const page = await pdf.getPage(pageNum);
        if (cancelled) return;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawAnns: any[] = await page.getAnnotations();
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1, rotation });
        const naturalHeight = viewport.height;
        const links = rawAnns
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((a: any) => a.subtype === 'Link' && typeof a.url === 'string' && /^https?:\/\//i.test(a.url))
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((a: any) => ({ rect: a.rect as [number, number, number, number], url: a.url as string, naturalHeight }));
        setLinkAnns(links);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, [pdf, pageNum, rotation]);

  /* Render canvas + text layer */
  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerDiv = textLayerRef.current;
    if (!canvas || !textLayerDiv) return;
    let cancelled = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let renderTask: any = null;

    // Detect GPU context loss (e.g. GPU process crash, memory pressure) and
    // schedule a full repaint so the page doesn't stay blank.
    const onContextLost = (e: Event) => {
      e.preventDefault();
      if (!cancelled) {
        setTimeout(() => setVisibilityTick((t) => t + 1), 100);
      }
    };
    // When the GPU process comes back the canvas is blank again; repaint once
    // the context has been restored instead of waiting for the next tab switch.
    const onContextRestored = () => {
      if (!cancelled) setVisibilityTick((t) => t + 1);
    };
    canvas.addEventListener('contextlost', onContextLost);
    canvas.addEventListener('contextrestored', onContextRestored);

    const renderToken = beginPageRender(pdf, pageNum);
    const effectSeq = ++effectSeqRef.current;
    renderInFlightRef.current = true;

    const cleanupPage = (page: { cleanup: () => unknown }): void =>
      cleanupPageIfLatest(pdf, pageNum, renderToken, page);

    const scheduleRetry = (): void => {
      if (cancelled || renderRetryRef.current >= 3) return;
      renderRetryRef.current++;
      if (renderRetryTimerRef.current) clearTimeout(renderRetryTimerRef.current);
      renderRetryTimerRef.current = setTimeout(() => {
        renderRetryTimerRef.current = null;
        if (!cancelled) setVisibilityTick((t) => t + 1);
      }, 150 * renderRetryRef.current);
    };

    const doRender = async () => {
      // Wait for a global render slot before parsing/rasterising.  Priority is
      // the distance from the visible page so the page under the viewport is
      // served before prefetched neighbours, even if they mounted first.
      const renderPriority = Math.abs(pageNum - (currentPageRef.current || pageNum));
      const releaseSlot = await acquireRenderSlot(renderPriority);
      if (cancelled) {
        releaseSlot();
        return;
      }

      try {
        const page = await pdf.getPage(pageNum);
        if (cancelled) {
          cleanupPage(page);
          return;
        }

        // Off-screen pages are prefetched at preview quality: they paint
        // several times faster and use a fraction of the canvas memory, so
        // the pages below/above the viewport are already painted when a fast
        // scroll reaches them.  The IntersectionObserver upgrades them to
        // display resolution once they are actually on screen.
        const onScreen = isElementOnScreen(wrapRef.current);
        const fullDpr = getFullRenderDpr();
        const dpr = onScreen ? fullDpr : Math.min(fullDpr, PREFETCH_DPR);
        const cssViewport = page.getViewport({ scale, rotation });
        // Absolute pixel scale, clamped so the canvas stays inside the memory
        // budget.  The canvas is still laid out at cssWidth x cssHeight, so
        // text and annotation coordinates are unaffected by the clamp.
        const baseViewport = page.getViewport({ scale: 1, rotation });
        const renderScale = getSafeRenderScale(
          baseViewport,
          scale * dpr,
          onScreen ? MAX_CANVAS_PIXELS : MAX_PREFETCH_PIXELS,
          onScreen ? MAX_CANVAS_DIM : MAX_PREFETCH_DIM,
        );
        const canvasViewport = page.getViewport({ scale: renderScale, rotation });

        // For rotation: blank the canvas immediately at the new size so the
        // browser doesn't stretch old content to the wrong aspect ratio.
        if (sizeChangeIsRotation.current) {
          setPainted(false);
          canvas.width = Math.floor(canvasViewport.width);
          canvas.height = Math.floor(canvasViewport.height);
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;
          canvas.style.transform = "";
          canvas.style.transformOrigin = "";
        }

        // Only double-buffer small pages.  A large offscreen canvas doubles
        // the peak allocation for exactly the pages that are already
        // expensive, so those render directly into the visible canvas.
        const outputPixels = canvasViewport.width * canvasViewport.height;
        const useOffscreen = outputPixels <= MAX_OFFSCREEN_PIXELS;
        const renderTarget: HTMLCanvasElement = useOffscreen
          ? document.createElement("canvas")
          : canvas;
        if (useOffscreen) {
          renderTarget.width = Math.floor(canvasViewport.width);
          renderTarget.height = Math.floor(canvasViewport.height);
        } else {
          // Rendering straight into the visible canvas clears it.  Cover the
          // white/empty surface with the loading placeholder while it paints.
          setPainted(false);
          canvas.width = Math.floor(canvasViewport.width);
          canvas.height = Math.floor(canvasViewport.height);
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;
          canvas.style.transform = "";
          canvas.style.transformOrigin = "";
        }

        const renderCtx = renderTarget.getContext("2d");
        if (!renderCtx || cancelled) {
          cleanupPage(page);
          if (!cancelled) scheduleRetry();
          return;
        }

        const task = page.render({
          canvas: renderTarget,
          canvasContext: renderCtx,
          viewport: canvasViewport,
        });
        renderTask = task;
        try {
          await task.promise;
        } catch (err: any) {
          // RenderingCancelledException is expected — not a real error
          if (err?.name !== "RenderingCancelledException") {
            console.error(err);
            scheduleRetry();
          }
          cleanupPage(page);
          return;
        }
        if (cancelled) {
          cleanupPage(page);
          return;
        }

        if (useOffscreen) {
          // Atomically copy the finished offscreen render to the visible
          // canvas so there is no blank frame.
          canvas.width = renderTarget.width;
          canvas.height = renderTarget.height;
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;
          canvas.style.transform = "";
          canvas.style.transformOrigin = "";

          const ctx = canvas.getContext("2d");
          if (!ctx || cancelled) {
            cleanupPage(page);
            if (!cancelled) scheduleRetry();
            return;
          }
          ctx.drawImage(renderTarget, 0, 0);
        }

        // Raster is complete.  Show the page and free the rasterisation slot
        // immediately — the text layer below is cheap compared to page
        // rasterisation and must not hold up pages that are about to scroll
        // into view.
        hasPaintedRef.current = true;
        renderedDprRef.current = dpr;
        renderRetryRef.current = 0;
        setPainted(true);
        releaseSlot();

        // The viewport may have caught up while this page was rendering as an
        // off-screen preview.  Upgrade it to full resolution once it has been
        // on screen for a moment (a fast scroll can carry it away again).
        if (
          dpr < fullDpr - 0.05 &&
          !cancelled &&
          isElementOnScreen(wrapRef.current)
        ) {
          renderRetryTimerRef.current = setTimeout(() => {
            renderRetryTimerRef.current = null;
            if (!cancelled && isElementOnScreen(wrapRef.current)) {
              setVisibilityTick((t) => t + 1);
            }
          }, 180);
        }

      textLayerDiv.innerHTML = "";
      textLayerDiv.style.setProperty("--scale-factor", `${scale}`);
      textLayerDiv.style.setProperty("--total-scale-factor", `${scale}`);
      textLayerDiv.style.setProperty(
        "--scale-round-x",
        `${1 / (scale * dpr)}px`,
      );
      textLayerDiv.style.setProperty(
        "--scale-round-y",
        `${1 / (scale * dpr)}px`,
      );

      const textContent = await page.getTextContent({
        includeMarkedContent: true,
        disableNormalization: true,
      });
      if (cancelled) {
        cleanupPage(page);
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const tl = new (pdfjsLib as any).TextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport: cssViewport,
      });
      await tl.render();
      if (cancelled) {
        cleanupPage(page);
        return;
      }

      /* ── Manual drag selection ─────────────────────────────────────────────
         Native browser selection in pdf.js text layers tends to jump through
         inter-line gaps. We block native drag-selection and manually update
         the Selection range only when the pointer is inside strict text bands.
      ──────────────────────────────────────────────────────────────────── */

      let dragSelecting = false;
      let anchorNode: Node | null = null;
      let anchorOffset = 0;
      let lastAppliedEndNode: Node | null = null;
      let lastAppliedEndOffset = -1;
      let rafPending = false;

      // Reusable Range to avoid per-move allocations
      const reusableRange = document.createRange();
      // Cache the Selection object
      const cachedSel = window.getSelection();

      type HitBand = { left: number; top: number; right: number; bottom: number };

      const onSelectStart = (evt: Event) => {
        evt.preventDefault();
      };
      textLayerDiv.addEventListener("selectstart", onSelectStart);

      const getSelectableSpan = (node: Node | null): HTMLElement | null => {
        if (!node) return null;
        const el =
          node.nodeType === Node.TEXT_NODE
            ? node.parentElement
            : (node as HTMLElement | null);
        if (!el) return null;

        const span = el.closest("span");
        if (!span || !span.closest('.textLayer')) return null;
        if (span.getAttribute("role") === "img") return null;
        return span;
      };

      const pointInsideRect = (
        clientX: number,
        clientY: number,
        rect: HitBand,
      ): boolean => {
        return (
          clientX >= rect.left &&
          clientX <= rect.right &&
          clientY >= rect.top &&
          clientY <= rect.bottom
        );
      };

      const getSpanHitBands = (span: HTMLElement, strict: boolean): HitBand[] => {
        const bands: HitBand[] = [];
        const rects = span.getClientRects();
        for (const rect of rects) {
          const maxInset = Math.max(0, rect.height / 2 - 1);
          const verticalInset = strict
            ? Math.min(Math.max(rect.height * 0.08, 0.5), maxInset)
            : 0;
          const horizontalInset = strict
            ? Math.min(Math.max(rect.width * 0.005, 0), 0.5)
            : 0;

          const left = rect.left + horizontalInset;
          const top = rect.top + verticalInset;
          const right = rect.right - horizontalInset;
          const bottom = rect.bottom - verticalInset;

          if (right > left && bottom > top) {
            bands.push({ left, top, right, bottom });
          }
        }

        return bands;
      };

      const isPointInsideSpanBand = (
        span: HTMLElement,
        clientX: number,
        clientY: number,
        strict: boolean,
      ): boolean => {
        const hitBands = getSpanHitBands(span, strict);
        for (const hitBand of hitBands) {
          if (pointInsideRect(clientX, clientY, hitBand)) {
            return true;
          }
        }

        return false;
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const caretRangeFromPoint: ((x: number, y: number) => Range | null) | undefined =
        (document as any).caretRangeFromPoint?.bind(document);

      const getCaretRangeFromPoint = (
        clientX: number,
        clientY: number,
      ): Range | null => {
        return caretRangeFromPoint?.(clientX, clientY) ?? null;
      };

      const selectWord = (textNode: Node, offset: number) => {
        if (textNode.nodeType !== Node.TEXT_NODE || !cachedSel) return;
        const text = textNode.textContent || "";
        let start = offset;
        let end = offset;
        const isWordChar = (c: string) => /\w/.test(c);
        if (offset < text.length && isWordChar(text[offset])) {
          while (start > 0 && isWordChar(text[start - 1])) start--;
          while (end < text.length && isWordChar(text[end])) end++;
        } else if (offset > 0 && isWordChar(text[offset - 1])) {
          while (start > 0 && isWordChar(text[start - 1])) start--;
          while (end < text.length && isWordChar(text[end])) end++;
        }
        if (start !== end) {
          reusableRange.setStart(textNode, start);
          reusableRange.setEnd(textNode, end);
          cachedSel.removeAllRanges();
          cachedSel.addRange(reusableRange);
        }
      };

      const selectLine = (span: HTMLElement) => {
        if (!cachedSel) return;
        reusableRange.selectNodeContents(span);
        cachedSel.removeAllRanges();
        cachedSel.addRange(reusableRange);
      };

      const clearTextLayerSelection = () => {
        if (!cachedSel || cachedSel.rangeCount === 0) return;
        const range = cachedSel.getRangeAt(0);
        if (
          textLayerDiv.contains(range.startContainer) ||
          textLayerDiv.contains(range.endContainer)
        ) {
          cachedSel.removeAllRanges();
        }
      };

      const onDblClick = (evt: MouseEvent) => {
        const caretRange = getCaretRangeFromPoint(evt.clientX, evt.clientY);
        if (!caretRange) return;
        const caretSpan = getSelectableSpan(caretRange.startContainer);
        if (!caretSpan) return;
        evt.preventDefault();
        selectWord(caretRange.startContainer, caretRange.startOffset);
      };
      textLayerDiv.addEventListener("dblclick", onDblClick);

      const onMouseDown = (evt: MouseEvent) => {
        if (evt.button !== 0) return;
        const caretRange = getCaretRangeFromPoint(evt.clientX, evt.clientY);
        if (!caretRange) {
          clearTextLayerSelection();
          return;
        }
        const caretSpan = getSelectableSpan(caretRange.startContainer);
        if (!caretSpan) {
          clearTextLayerSelection();
          return;
        }
        if (!isPointInsideSpanBand(caretSpan, evt.clientX, evt.clientY, false)) {
          clearTextLayerSelection();
          return;
        }

        evt.preventDefault();

        // Triple-click: select entire span/line
        if (evt.detail >= 3) {
          selectLine(caretSpan);
          return;
        }

        // Double-click: select word
        if (evt.detail === 2) {
          selectWord(caretRange.startContainer, caretRange.startOffset);
          return;
        }

        // Shift+Click: extend existing selection to the clicked point
        if (evt.shiftKey && cachedSel && cachedSel.rangeCount > 0) {
          const existing = cachedSel.getRangeAt(0);
          const clickNode = caretRange.startContainer;
          const clickOff = caretRange.startOffset;
          // Keep the opposite end of the current selection as anchor
          const cmp = existing.startContainer.compareDocumentPosition(clickNode);
          const clickIsAfterStart =
            cmp === 0
              ? existing.startOffset <= clickOff
              : !!(cmp & Node.DOCUMENT_POSITION_FOLLOWING);
          if (clickIsAfterStart) {
            reusableRange.setStart(existing.startContainer, existing.startOffset);
            reusableRange.setEnd(clickNode, clickOff);
          } else {
            reusableRange.setStart(clickNode, clickOff);
            reusableRange.setEnd(existing.endContainer, existing.endOffset);
          }
          cachedSel.removeAllRanges();
          cachedSel.addRange(reusableRange);
          return;
        }

        // Single click: start drag selection
        dragSelecting = true;
        anchorNode = caretRange.startContainer;
        anchorOffset = caretRange.startOffset;
        lastAppliedEndNode = anchorNode;
        lastAppliedEndOffset = anchorOffset;
        activeDragAnchorPage = pageNum;

        if (!cachedSel) return;
        reusableRange.setStart(anchorNode, anchorOffset);
        reusableRange.collapse(true);
        cachedSel.removeAllRanges();
        cachedSel.addRange(reusableRange);
      };
      textLayerDiv.addEventListener("mousedown", onMouseDown);

      const isInputFocused = () => {
        const active = document.activeElement;
        return (
          active &&
          (active.tagName === "INPUT" ||
            active.tagName === "TEXTAREA" ||
            (active as HTMLElement).isContentEditable)
        );
      };

      const hasSelectionInTextLayer = () => {
        if (!cachedSel || cachedSel.rangeCount === 0) return false;
        const r = cachedSel.getRangeAt(0);
        return (
          !r.collapsed &&
          textLayerDiv.contains(r.startContainer)
        );
      };

      const onKeyDown = (evt: KeyboardEvent) => {
        const ctrl = evt.ctrlKey || evt.metaKey;

        // --- Escape: clear selection -----------------------------------------------
        if (evt.key === "Escape" && hasSelectionInTextLayer()) {
          cachedSel?.removeAllRanges();
          return;
        }

        // --- Ctrl+C: copy selected text --------------------------------------------
        if (ctrl && evt.key === "c" && hasSelectionInTextLayer()) {
          const text = cachedSel!.toString();
          if (text) {
            evt.preventDefault();
            navigator.clipboard.writeText(text);
          }
          return;
        }

        // --- Ctrl+A: select all text in hovered page text layer --------------------
        if (ctrl && evt.key === "a") {
          if (isInputFocused()) return;
          if (!textLayerDiv.closest(".pdf-page-wrapper:hover")) return;
          evt.preventDefault();
          if (cachedSel) {
            reusableRange.selectNodeContents(textLayerDiv);
            cachedSel.removeAllRanges();
            cachedSel.addRange(reusableRange);
          }
          return;
        }

        // --- Keyboard selection extension (Shift+Arrow, Shift+Home/End, etc.) ------
        // Only act when there is already a selection inside this text layer,
        // or a collapsed caret inside it.
        if (!evt.shiftKey) return;
        if (isInputFocused()) return;
        if (!cachedSel || cachedSel.rangeCount === 0) return;
        const curRange = cachedSel.getRangeAt(0);
        if (!textLayerDiv.contains(curRange.startContainer)) return;

        // Use Selection.modify() — non-standard but supported in all Chromium
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sel = cachedSel as any;
        if (typeof sel.modify !== "function") return;

        let granularity: string | null = null;
        let direction: "forward" | "backward" | null = null;

        switch (evt.key) {
          case "ArrowRight":
            granularity = ctrl ? "word" : "character";
            direction = "forward";
            break;
          case "ArrowLeft":
            granularity = ctrl ? "word" : "character";
            direction = "backward";
            break;
          case "ArrowDown":
            granularity = "line";
            direction = "forward";
            break;
          case "ArrowUp":
            granularity = "line";
            direction = "backward";
            break;
          case "Home":
            granularity = ctrl ? "documentboundary" : "lineboundary";
            direction = "backward";
            break;
          case "End":
            granularity = ctrl ? "documentboundary" : "lineboundary";
            direction = "forward";
            break;
          default:
            return;
        }

        if (granularity && direction) {
          evt.preventDefault();
          sel.modify("extend", direction, granularity);
        }
      };
      document.addEventListener("keydown", onKeyDown);

      const applySelectionAtPoint = (clientX: number, clientY: number) => {
        if (!dragSelecting || !anchorNode || !cachedSel) return;

        // If the anchor node was detached (page virtualised / re-rendered),
        // abort the drag — the selection can't be extended.
        if (!document.contains(anchorNode)) {
          dragSelecting = false;
          anchorNode = null;
          activeDragAnchorPage = null;
          return;
        }

        const caretRange = getCaretRangeFromPoint(clientX, clientY);
        if (!caretRange) return;
        const endNode = caretRange.startContainer;
        const endOffset = caretRange.startOffset;

        const caretSpan = getSelectableSpan(endNode);
        if (!caretSpan) return;

        // Use loose band checking during drag — much more forgiving than strict
        // (strict insets 8% vertically, loose insets ~1%) so the selection
        // doesn't get stuck, but still prevents bleeding through whitespace gaps.
        if (!isPointInsideSpanBand(caretSpan, clientX, clientY, false)) return;

        // Skip if caret didn't move
        if (endNode === lastAppliedEndNode && endOffset === lastAppliedEndOffset) return;

        const cmp = anchorNode.compareDocumentPosition(endNode);
        const forward =
          cmp === 0
            ? anchorOffset <= endOffset
            : !!(cmp & Node.DOCUMENT_POSITION_FOLLOWING);

        try {
          if (forward) {
            reusableRange.setStart(anchorNode, anchorOffset);
            reusableRange.setEnd(endNode, endOffset);
          } else {
            reusableRange.setStart(endNode, endOffset);
            reusableRange.setEnd(anchorNode, anchorOffset);
          }

          cachedSel.removeAllRanges();
          cachedSel.addRange(reusableRange);

          lastAppliedEndNode = endNode;
          lastAppliedEndOffset = endOffset;
        } catch {
          // Range endpoints in incompatible DOM subtrees — keep existing selection
        }
      };

      const onMouseMove = (evt: MouseEvent) => {
        if (!dragSelecting || !anchorNode) return;
        // Throttle to one update per animation frame for smooth 60fps selection
        if (rafPending) return;
        rafPending = true;
        const cx = evt.clientX;
        const cy = evt.clientY;
        requestAnimationFrame(() => {
          rafPending = false;
          applySelectionAtPoint(cx, cy);
        });
      };
      document.addEventListener("mousemove", onMouseMove);

      const onMouseUp = () => {
        dragSelecting = false;
        anchorNode = null;
        anchorOffset = 0;
        rafPending = false;
        lastAppliedEndNode = null;
        lastAppliedEndOffset = -1;
        activeDragAnchorPage = null;
      };
      document.addEventListener("mouseup", onMouseUp);

      // Store cleanup references so the effect teardown can remove them.
      cleanupSelectionRef.mousedown = onMouseDown;
      cleanupSelectionRef.mouseup = onMouseUp;
      cleanupSelectionRef.mousemove = onMouseMove;
      cleanupSelectionRef.selectstart = onSelectStart;
      cleanupSelectionRef.keydown = onKeyDown;
      cleanupSelectionRef.dblclick = onDblClick;
      cleanupSelectionRef.div = textLayerDiv;

        cleanupPage(page);
      } finally {
        releaseSlot();
        if (effectSeqRef.current === effectSeq) {
          renderInFlightRef.current = false;
        }
      }
    };
    doRender().catch(console.error);

    return () => {
      cancelled = true;
      if (effectSeqRef.current === effectSeq) {
        renderInFlightRef.current = false;
      }
      if (renderRetryTimerRef.current) {
        clearTimeout(renderRetryTimerRef.current);
        renderRetryTimerRef.current = null;
      }
      // Remove GPU context listeners
      try {
        canvas.removeEventListener('contextlost', onContextLost);
        canvas.removeEventListener('contextrestored', onContextRestored);
      } catch { /* ignore */ }
      // Cancel the in-flight pdf.js render task so it doesn't write to
      // the canvas after this component unmounts or re-renders
      try {
        (renderTask as any)?.cancel();
      } catch {
        /* ignore */
      }
      // Remove selection listeners from previous render cycle
      if (cleanupSelectionRef.div && cleanupSelectionRef.mousedown) {
        cleanupSelectionRef.div.removeEventListener(
          "mousedown",
          cleanupSelectionRef.mousedown,
        );
      }
      if (cleanupSelectionRef.div && cleanupSelectionRef.selectstart) {
        cleanupSelectionRef.div.removeEventListener(
          "selectstart",
          cleanupSelectionRef.selectstart,
        );
      }
      if (cleanupSelectionRef.mouseup) {
        document.removeEventListener("mouseup", cleanupSelectionRef.mouseup);
      }
      if (cleanupSelectionRef.mousemove) {
        document.removeEventListener(
          "mousemove",
          cleanupSelectionRef.mousemove,
        );
      }
      if (cleanupSelectionRef.keydown) {
        document.removeEventListener("keydown", cleanupSelectionRef.keydown);
      }
      if (cleanupSelectionRef.div && cleanupSelectionRef.dblclick) {
        cleanupSelectionRef.div.removeEventListener(
          "dblclick",
          cleanupSelectionRef.dblclick,
        );
      }
      cleanupSelectionRef.mousedown = null;
      cleanupSelectionRef.mouseup = null;
      cleanupSelectionRef.mousemove = null;
      cleanupSelectionRef.selectstart = null;
      cleanupSelectionRef.keydown = null;
      cleanupSelectionRef.dblclick = null;
      cleanupSelectionRef.div = null;
    };
  }, [pdf, pageNum, scale, cssWidth, cssHeight, rotation, _renderNonce, visibilityTick]);

  return (
    <div
      ref={wrapRef}
      className="pdf-page-wrapper"
      data-page-number={pageNum}
      style={{
        position: "relative",
        width: cssWidth,
        height: cssHeight,
        flexShrink: 0,
        marginBottom: PAGE_GAP,
        boxShadow: "0 2px 8px rgba(0,0,0,0.5)",
        background: "#ffffff",
        cursor:
          activeTool === "sticky"
            ? "crosshair"
            : activeTool === "draw"
              ? "crosshair"
              : activeTool === "eraser"
                ? "crosshair"
                : activeTool === "highlight"
                  ? "crosshair"
                  : activeTool === "textbox"
                    ? "crosshair"
                    : "default",
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          display: "block",
          position: "absolute",
          top: 0,
          left: 0,
          width: cssWidth,
          height: cssHeight,
          background: "#fff",
          pointerEvents: "none",
        }}
      />
      {!painted && (
        <div className="pdf-page-placeholder" aria-hidden="true">
          <div className="pdf-page-placeholder__spinner" />
          <span>Page {pageNum}</span>
        </div>
      )}
      <div ref={textLayerRef} className="textLayer" />
      {/* ── PDF link annotation overlays ── */}
      {linkAnns.map((link, i) => (
        <div
          key={i}
          style={{
            position: 'absolute',
            left: link.rect[0] * scale,
            top: (link.naturalHeight - link.rect[3]) * scale,
            width: (link.rect[2] - link.rect[0]) * scale,
            height: (link.rect[3] - link.rect[1]) * scale,
            cursor: activeTool === 'none' ? 'pointer' : 'default',
            pointerEvents: activeTool === 'none' ? 'auto' : 'none',
            zIndex: 4,
          }}
          onClick={(e) => {
            e.stopPropagation();
            window.electronAPI.openExternal(link.url);
          }}
          title={link.url}
        />
      ))}
      <AnnotationLayer
        activeTool={activeTool}
        highlightColor={highlightColor}
        fileId={fileId}
        page={pageNum}
        vaultPath={vaultPath}
        cssWidth={cssWidth}
        cssHeight={cssHeight}
        wrapperRef={wrapRef}
        annotations={annotations.filter((a) => a.page === pageNum)}
        onAnnotationCreated={onAnnotationCreated}
        onAnnotationDeleted={onAnnotationDeleted}
        onAnnotationUpdated={onAnnotationUpdated}
        fontSize={propFontSize}
        textColor={propTextColor}
        zoom={propZoom}
      />
    </div>
  );
});

/* ═══════════════════════════════════════════════════════════════════════════════
   PDFViewer — main component
═══════════════════════════════════════════════════════════════════════════════ */
export const PDFViewer: React.FC<Props> = ({
  filePath,
  fileId = "",
  vaultPath = null,
  initialPage,
  scrollNonce,
  isActive = true,
}) => {
  const effectiveFileId = fileId || filePath;

  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageMeta, setPageMeta] = useState<PageMeta | null>(null); // page-1 size (base scale)
  const [perPageMeta, setPerPageMeta] = useState<PageMeta[]>([]); // per-page sizes
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState(1.0);
  const [activeTool, setActiveTool] = useState<PDFTool>("none");
  const [hlColor, setHlColor] = useState("#fde68a");
  const [fontSize, setFontSize] = useState(14);
  const [textColor, setTextColor] = useState("#1a1a1a");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [pendingAnnotations, setPendingAnnotations] = useState<Annotation[]>(
    [],
  );
  const [deletedAnnotationIds, setDeletedAnnotationIds] = useState<Set<string>>(
    new Set(),
  );
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [visibleRange, setVisibleRange] = useState<[number, number]>([1, 3]);
  const [pdfLoadNonce, setPdfLoadNonce] = useState(0);
  const [renderNonce, setRenderNonce] = useState(0);
  const [pageCtxMenu, setPageCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [notePickerPos, setNotePickerPos] = useState<{ top: number; left: number } | null>(null);
  const [rotation, setRotation] = useState(0);
  /** Scroll position to restore after a save-triggered reload.
   *  Stores { pageNum, offsetFromPageTop } instead of raw pixel offset so
   *  the scroll survives coordinate-space changes between PDF reloads. */
  const pendingRestoreScrollRef = useRef<{ pageNum: number; offset: number; rawScrollTop: number } | null>(null);
  /** Scroll position saved when the tab becomes inactive, so we can restore it
   *  when the tab becomes visible again (browsers reset scrollTop on display:none). */
  const savedScrollTopRef = useRef<number | null>(null);
  /** Tracks the last applied initialPage + scrollNonce so the effect doesn't
   *  re-scroll when only pageMeta changes (e.g. after a tab switch). */
  const appliedInitialScrollRef = useRef<string | null>(null);
  /** Width the current baseScale / page metadata was computed for.  The
   *  ResizeObserver only rebuilds page dimensions when the real width changes;
   *  hidden→visible transitions with the same width just repaint. */
  const lastLayoutWidthRef = useRef(0);
  /** Monotonic token so overlapping async layout rebuilds can be discarded. */
  const layoutRebuildTokenRef = useRef(0);

  /* ── Toast state for "Note saved" notification ───────────────────────────── */
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      const { noteTitle } = (e as CustomEvent<{ noteTitle: string }>).detail;
      setToastMessage(`Note saved to ${noteTitle}`);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
    };
    window.addEventListener('noteSavedToast', handler);
    return () => {
      window.removeEventListener('noteSavedToast', handler);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  /* ── Catch unhandled promise rejections (prevents Electron crash) ────────── */
  useEffect(() => {
    const handler = (e: PromiseRejectionEvent) => {
      // Log but prevent the default handling (which terminates the process)
      e.preventDefault();
      console.warn('[PDFViewer] Unhandled rejection:', e.reason);
    };
    window.addEventListener('unhandledrejection', handler);
    return () => window.removeEventListener('unhandledrejection', handler);
  }, []);

  /* ── Dismiss context menu on outside click / Escape ────────────────────── */
  useEffect(() => {
    if (!pageCtxMenu) return;
    const dismiss = () => setPageCtxMenu(null);
    window.addEventListener("click", dismiss);
    window.addEventListener("dismissFileCtxMenu", dismiss);
    window.addEventListener("toolchange", dismiss);
    window.addEventListener("zoomchange", dismiss);
    return () => {
      window.removeEventListener("click", dismiss);
      window.removeEventListener("dismissFileCtxMenu", dismiss);
      window.removeEventListener("toolchange", dismiss);
      window.removeEventListener("zoomchange", dismiss);
    };
  }, [pageCtxMenu]);

  /* ── Search state ────────────────────────────────────────────────────────── */
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<Array<{ page: number; indexInPage: number }>>([]); 
  const [currentMatchIdx, setCurrentMatchIdx] = useState(0);
  const pageTextsRef = useRef<Map<number, { items: string[]; fullText: string }>>(new Map());
  const searchInputRef = useRef<HTMLInputElement>(null);
  const highlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastScrolledMatchRef = useRef<number>(-1);

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const visiblePages = useRef(new Set<number>());
  const baseScaleRef = useRef(1);
  const isPanning = useRef(false);
  const panStart = useRef({ x: 0, y: 0, scrollLeft: 0, scrollTop: 0 });
  const prevActiveRef = useRef(isActive);
  const prevActiveInRenderRef = useRef(isActive);
  prevActiveInRenderRef.current = isActive;
  /** Live active flag for event listeners that are registered once. */
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  // Keep a ref to the latest DB annotations so onAnnotationUpdated can check
  // whether an annotation is already persisted without needing it as a dep.
  const annotationsRef = useRef<Annotation[]>([]);
  useEffect(() => { annotationsRef.current = annotations; }, [annotations]);


  /* ── Per-page cumulative offsets for accurate scroll math ─────────────────── */
  const cumulativeOffsets = useMemo(() => {
    if (perPageMeta.length === 0) return [];
    const isSwapped = rotation === 90 || rotation === 270;
    const offsets: number[] = [0];
    for (let i = 0; i < perPageMeta.length; i++) {
      const h = Math.floor((isSwapped ? perPageMeta[i].width : perPageMeta[i].height) * zoom);
      offsets.push(offsets[i] + h + PAGE_GAP);
    }
    return offsets;
  }, [perPageMeta, zoom, rotation]);

  /** Get Y offset of the top of page N (1-indexed) */
  const getPageTop = useCallback((pageNum: number): number => {
    if (cumulativeOffsets.length === 0) return 0;
    const idx = Math.max(0, Math.min(pageNum - 1, cumulativeOffsets.length - 2));
    return cumulativeOffsets[idx] ?? 0;
  }, [cumulativeOffsets]);

  /** Get page number (1-indexed) at a given scroll offset */
  const getPageAtOffset = useCallback((offset: number): number => {
    if (cumulativeOffsets.length < 2) return 1;
    let lo = 0, hi = cumulativeOffsets.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cumulativeOffsets[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return Math.max(1, Math.min(numPages, lo + 1));
  }, [cumulativeOffsets, numPages]);

  /** Get CSS width/height for a specific page (1-indexed) */
  const getPageCssSize = useCallback((pageNum: number): { w: number; h: number } => {
    if (perPageMeta.length === 0) return { w: 0, h: 0 };
    const idx = Math.min(pageNum - 1, perPageMeta.length - 1);
    const meta = perPageMeta[idx];
    const isSwapped = rotation === 90 || rotation === 270;
    return {
      w: Math.floor((isSwapped ? meta.height : meta.width) * zoom),
      h: Math.floor((isSwapped ? meta.width : meta.height) * zoom),
    };
  }, [perPageMeta, zoom, rotation]);

  /** Compute the window of pages to keep mounted: every page intersecting the
   *  viewport plus a page-based prefetch window (not a pixel buffer, which
   *  degenerates at high zoom), capped so total canvas memory stays bounded. */
  const getVisibleRange = useCallback(
    (scrollTop: number, viewportH: number): [number, number] => {
      if (cumulativeOffsets.length < 2 || numPages < 1) return [1, 1];

      const firstVisible = getPageAtOffset(Math.max(0, scrollTop));
      const lastVisible = Math.max(
        firstVisible,
        getPageAtOffset(Math.max(0, scrollTop + viewportH)),
      );

      let first = firstVisible;
      let last = lastVisible;
      const zoomed = zoom > 1.5;
      const prefetch = zoomed ? PAGE_PREFETCH_ZOOMED : PAGE_PREFETCH_NORMAL;
      const maxMounted = zoomed ? MAX_MOUNTED_PAGES_ZOOMED : MAX_MOUNTED_PAGES;
      // Bias the window slightly forward: readers scroll down far more often
      // than up, and pages already painted below the viewport are what keep a
      // fast scroll from showing blank sheets.
      for (
        let d = 0;
        d < prefetch && last - first + 1 < maxMounted;
        d++
      ) {
        if (last < numPages && last - first + 1 < maxMounted) last++;
        if (
          d < prefetch - 1 &&
          first > 1 &&
          last - first + 1 < maxMounted
        ) {
          first--;
        }
      }

      // Keep the drag-anchor page mounted so its DOM nodes stay alive.
      if (activeDragAnchorPage != null) {
        first = Math.min(first, activeDragAnchorPage);
        last = Math.max(last, activeDragAnchorPage);
      }

      return [Math.max(1, first), Math.min(numPages, last)];
    },
    [cumulativeOffsets, getPageAtOffset, numPages, zoom],
  );

  /* ── Load PDF ──────────────────────── */
  useEffect(() => {
    if (!filePath) return;
    let cancelled = false;
    let doc: PDFDocumentProxy | null = null;
    let handedOff = false;
    setLoading(true);
    setError(null);
    setPdf(null);
    setNumPages(0);
    setPageMeta(null);
    setPerPageMeta([]);
    // Only reset currentPage when not restoring scroll after save
    if (pendingRestoreScrollRef.current == null) {
      setCurrentPage(1);
    }
    visiblePages.current.clear();

    (async () => {
      const data = await window.electronAPI.readFile(filePath);
      if (cancelled) return;
      doc = await pdfjsLib.getDocument({ data }).promise;
      if (cancelled) return;

      const n = doc.numPages;
      if (n === 0) {
        setError("PDF has no pages");
        setLoading(false);
        return;
      }

      // Use page 1 for base scale (fit-to-width)
      const page1 = await doc.getPage(1);
      if (cancelled) return;
      const vp1 = page1.getViewport({ scale: 1 });
      const containerW = scrollRef.current?.clientWidth || 800;
      const baseScale = (containerW - 32) / vp1.width;
      baseScaleRef.current = baseScale;
      lastLayoutWidthRef.current = containerW;

      const vp = page1.getViewport({ scale: baseScale });
      const page1Meta: PageMeta = {
        width: Math.floor(vp.width),
        height: Math.floor(vp.height),
      };

      // Fetch actual dimensions for every page in parallel batches.  The old
      // sequential getPage() loop stalled startup on 1000+ page documents.
      const allMeta = await buildPageMeta(
        doc,
        n,
        baseScale,
        page1Meta,
        () => cancelled,
      );
      if (cancelled || !allMeta) return;

      setNumPages(n);
      setPageMeta(page1Meta);
      setPerPageMeta(allMeta);
      setPdf(doc);
      handedOff = true;
      setLoading(false);

      // Restore scroll position after a save-triggered reload.
      // Uses the raw pixel offset (stable since page dimensions don't change
      // during saves) and dispatches a scroll event so the scroll handler
      // recomputes currentPage and visibleRange, which would otherwise stay
      // stale (set when scrollTop was 0 during the loading phase).
      if (pendingRestoreScrollRef.current != null) {
        const { rawScrollTop } = pendingRestoreScrollRef.current;
        pendingRestoreScrollRef.current = null;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (scrollRef.current) {
              scrollRef.current.scrollTop = rawScrollTop;
              scrollRef.current.dispatchEvent(new Event('scroll'));
            }
          });
        });
      }
    })().catch((err) => {
      if (cancelled) return;
      console.error("[PDFViewer] load error", err);
      setError(String(err));
      setLoading(false);
    });
    return () => {
      cancelled = true;
      // If the document never reached React state (unmount/reload while
      // loading), destroy it here.  Once handed off, the [pdf] effect owns it.
      if (doc && !handedOff) destroyPdfDoc(doc);
    };
  }, [filePath, pdfLoadNonce]);

  /* ── Own the PDF document lifetime ─────────────────────────────────────────
     Destroy the previous document only after React has committed the new one.
     The cleanup runs after the commit that swapped the state, so no mounted
     page is still rendering from the old document.  This replaces the old
     shared 15-document cache, which could destroy a document still in use by
     an open tab. */
  useEffect(() => {
    if (!pdf) return;
    return () => destroyPdfDoc(pdf);
  }, [pdf]);

  /* ── Restore scroll position + repaint when tab becomes active again ─────── */
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = isActive;

    // Tab just became ACTIVE — restore scroll and recompute visible range.
    // Scroll position was saved continuously by the scroll handler (see
    // computeRange below).  We cannot save it on deactivation because
    // the useEffect fires AFTER display:none is applied and scrollTop is
    // already reset to 0.
    if (!wasActive && isActive && pageMeta && !loading) {
      const el = scrollRef.current;
      if (el) {
        // Restore the saved scroll position (the browser has reset it to 0).
        if (savedScrollTopRef.current != null) {
          el.scrollTop = savedScrollTopRef.current;
        }
        // Use rAF to wait for the element to be visible and laid out before
        // recomputing the visible range; clientHeight is 0 until layout.
        requestAnimationFrame(() => {
          if (!scrollRef.current) return;
          // Re-apply saved scroll in case DOM wasn't ready on the first set.
          if (savedScrollTopRef.current != null) {
            scrollRef.current.scrollTop = savedScrollTopRef.current;
          }
          const scrollTop = scrollRef.current.scrollTop;
          const viewportH = scrollRef.current.clientHeight;
          if (cumulativeOffsets.length > 1 && viewportH > 0) {
            setVisibleRange(getVisibleRange(scrollTop, viewportH));
            const centerY = scrollTop + viewportH / 2;
            setCurrentPage(getPageAtOffset(centerY));
          }
          // Canvas backing stores may have been discarded by the GPU while hidden.
          // Bump renderNonce so every visible PDFPage re-paints its canvas.
          setRenderNonce((n) => n + 1);
        });
      }
    }
  }, [isActive, pageMeta, loading, zoom, numPages, cumulativeOffsets, getPageAtOffset, getVisibleRange]);

  /* ── Guard against stale tab activation (React batching edge case) ─────────
     React may batch multiple state updates so the effect above sees
     wasActive === isActive === true on the first run.  This secondary guard
     runs synchronously before paint and compares the ref value (updated at
     render time) against the committed value.  If they diverge, the tab
     just became active but the effect hasn't fired yet — force a repaint. */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !isActive || loading || !pageMeta) return;
    // If the container hasn't laid out yet (clientHeight is 0), wait for
    // the ResizeObserver to fire instead of rendering into a zero-height
    // container where pages would have NaN dimensions.
    if (el.clientHeight === 0) {
      const retry = () => {
        if (scrollRef.current?.clientHeight && scrollRef.current.clientHeight > 0) {
          setRenderNonce((n) => n + 1);
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(retry));
      return;
    }
    // If the ref says active but prevActiveRef is still false, the effect
    // hasn't run yet for this activation — bump renderNonce now.
    if (prevActiveInRenderRef.current && !prevActiveRef.current) {
      // Force immediate repaint before paint so no blank frame is shown
      setRenderNonce((n) => n + 1);
      prevActiveRef.current = true;
    }
  });

  /* ── IntersectionObserver on scroll container ─────────────────────────────
     Detects when the entire viewer becomes visible after a tab switch or
     window minimize/restore.  Forces all canvases to re-paint in case GPU
     discarded their backing bitmaps while hidden.  Works even if the
     per-page IntersectionObservers miss the transition (e.g. pages outside
     the visible range are placeholders with no wrapper mounted). */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let wasVisible = el.isConnected && el.clientWidth > 0 && el.clientHeight > 0;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            if (!wasVisible) {
              wasVisible = true;
              // Slight delay to let the browser finish laying out the elements
              requestAnimationFrame(() => {
                if (isActiveRef.current) setRenderNonce((n) => n + 1);
              });
            }
          } else {
            wasVisible = false;
          }
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /* ── Guard against DOM-reorder scroll resets (e.g. tab drag) ──────────────
     When React reorders sibling components (same key, different position in
     the children array), the browser detaches and reattaches the DOM node,
     resetting scrollTop to 0.  This runs synchronously before paint so we
     can restore the saved position before the user sees a flash.  We skip
     the fix during tab activation (handled above) and initial load.          */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !isActive || loading || !pageMeta) return;
    // If scrollTop is now 0 but we had a saved position > 0, the browser
    // must have reset it due to DOM reorder.
    if (
      el.scrollTop === 0 &&
      savedScrollTopRef.current != null &&
      savedScrollTopRef.current > 0
    ) {
      el.scrollTop = savedScrollTopRef.current;
    }
  });

  /* ── Scroll to initialPage after load ───────────────────────────────────── */
  useEffect(() => {
    if (!initialPage || perPageMeta.length === 0 || !scrollRef.current || loading) return;
    // Only scroll when initialPage or scrollNonce actually changed, not when
    // pageMeta is recalculated (e.g. ResizeObserver on tab switch).
    const key = `${initialPage}-${scrollNonce ?? 0}`;
    if (appliedInitialScrollRef.current === key) return;
    appliedInitialScrollRef.current = key;

    const el = scrollRef.current;
    const target = getPageTop(initialPage);
    el.scrollTop = target;

    // Update visibleRange now — setting scrollTop fires the scroll event
    // asynchronously, so without this the first render after a jump still
    // shows the old range.
    const viewportH = el.clientHeight || 600;
    setVisibleRange(getVisibleRange(target, viewportH));
  }, [initialPage, scrollNonce, perPageMeta, loading, getPageTop, getVisibleRange]);

  /* ── Annotations ─────────────────────────────────────────────────────────── */
  const loadAnnotations = useCallback(() => {
    if (!vaultPath) return;
    window.electronAPI
      .loadAnnotations(vaultPath, effectiveFileId)
      // Highlights and pen strokes are flattened into the PDF on save,
      // so reloading them as live overlays would draw them a second time.
      .then((data) => setAnnotations(data.filter(shouldRenderPersistedOverlay)))
      .catch(console.error);
  }, [effectiveFileId, vaultPath]);
  useEffect(() => {
    loadAnnotations();
  }, [loadAnnotations]);

  /* ── Listen for annotation saves from other windows ───────────────────────── */
  useEffect(() => {
    const normalizedLocal = filePath.replace(/\\/g, "/").toLowerCase();
    const unsub = window.electronAPI.onAnnotationsSaved((savedPath) => {
      const normalizedSaved = savedPath.replace(/\\/g, "/").toLowerCase();
      if (normalizedSaved === normalizedLocal) {
        loadAnnotations();
        setPdfLoadNonce((n) => n + 1);
      }
    });
    return unsub;
  }, [filePath, loadAnnotations]);

  /* ── Listen for PDF file changes from other windows ──────────────────────── */
  useEffect(() => {
    const normalizedLocal = filePath.replace(/\\/g, "/").toLowerCase();
    const unsub = window.electronAPI.onPdfFileChanged((changedPath) => {
      const normalizedChanged = changedPath.replace(/\\/g, "/").toLowerCase();
      if (normalizedChanged !== normalizedLocal) return;
      setPdfLoadNonce((n) => n + 1);
      loadAnnotations();
    });
    return unsub;
  }, [filePath, loadAnnotations]);

  /* ── Merged annotations (DB + pending - deleted) ─────────────────────────── */
  const mergedAnnotations = useMemo(() => {
    const dbAnns = annotations.filter((a) => !deletedAnnotationIds.has(a.id));
    // Deduplicate: pending might overlap with DB if loaded after a save
    const pendingIds = new Set(pendingAnnotations.map((a) => a.id));
    const combined = dbAnns.filter((a) => !pendingIds.has(a.id));
    return [...combined, ...pendingAnnotations];
  }, [annotations, pendingAnnotations, deletedAnnotationIds]);

  /* ── Dirty (unsaved changes) state ───────────────────────────────────────── */
  const hasUnsavedChanges =
    pendingAnnotations.length > 0 || deletedAnnotationIds.size > 0;

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("pdfDirtyChange", {
        detail: { filePath, dirty: hasUnsavedChanges },
      }),
    );
  }, [filePath, hasUnsavedChanges]);

  /* ── Annotation callbacks (buffer, don't persist) ────────────────────────── */
  const onAnnotationCreated = useCallback((ann: Annotation) => {
    setPendingAnnotations((prev) => [...prev, ann]);
  }, []);

  const onAnnotationDeleted = useCallback((annId: string) => {
    const isInDb = annotationsRef.current.some((a) => a.id === annId);

    // If it's pending, remove the queued version first.
    setPendingAnnotations((prev) => {
      const found = prev.find((a) => a.id === annId);
      if (found) return prev.filter((a) => a.id !== annId);
      return prev;
    });

    // Only persisted annotations need a DB delete on save.
    if (!isInDb) return;

    setDeletedAnnotationIds((prev) => {
      const copy = new Set(prev);
      copy.add(annId);
      return copy;
    });
  }, []);

  const onAnnotationUpdated = useCallback((ann: Annotation) => {
    const isInDb = annotationsRef.current.some((a) => a.id === ann.id);

    if (isInDb) {
      // DB annotation: optimistically update local state and queue the latest
      // version for persistence. Saving with the same id already replaces the
      // existing DB row, so this must not also be marked for deletion.
      setAnnotations((prev) => {
        const idx = prev.findIndex((a) => a.id === ann.id);
        if (idx < 0) return prev;
        const next = [...prev];
        next[idx] = ann;
        return next;
      });
      setDeletedAnnotationIds((prev) => {
        if (!prev.has(ann.id)) return prev;
        const copy = new Set(prev);
        copy.delete(ann.id);
        return copy;
      });
      setPendingAnnotations((prev) => {
        const idx = prev.findIndex((a) => a.id === ann.id);
        if (idx < 0) return [...prev, ann];
        const next = [...prev];
        next[idx] = ann;
        return next;
      });
    } else {
      // Purely pending annotation (not yet saved to DB): just update it
      // in-place so we never accidentally mark it for DB deletion.
      setPendingAnnotations((prev) => {
        const idx = prev.findIndex((a) => a.id === ann.id);
        if (idx < 0) return prev;
        const next = [...prev];
        next[idx] = ann;
        return next;
      });
    }
  }, []);

  /* ── Image upload handler — places at center of current page ───────────── */
  const onAddImage = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        const img = new Image();
        img.onload = () => {
          const maxDim = 0.3;
          const aspect = img.naturalWidth / img.naturalHeight;
          let w = maxDim;
          let h = maxDim / aspect;
          if (h > maxDim) { h = maxDim; w = maxDim * aspect; }
          const ann: ImageAnnotation = {
            id: uuidv4(), file_id: effectiveFileId, page: currentPage, type: 'image',
            x: 0.5 - w / 2, y: 0.5 - h / 2,
            width: w, height: h,
            dataUrl,
            rotation: 0,
          };
          onAnnotationCreated(ann);
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }, [effectiveFileId, onAnnotationCreated, currentPage]);

  /* -- Paste handler for images ------------------------------------------------ */
  useEffect(() => {
    if (!isActive) return;          // Only handle paste when this PDF tab is active

    const onPaste = (e: ClipboardEvent) => {
      // Don't intercept paste when the screenshot overlay is visible
      if (document.querySelector('[style*="z-index: 99999"]')) {
        return;
      }

      // Don't intercept paste when focus is inside an input, textarea, or
      // contenteditable element that isn't part of the PDF viewer
      const active = document.activeElement;
      if (active) {
        const tag = active.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'WEBVIEW') return;
        if ((active as HTMLElement).isContentEditable) return;
      }

      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          e.preventDefault();
          const blob = items[i].getAsFile();
          if (!blob) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            const dataUrl = ev.target?.result as string;
            const img = new Image();
            img.onload = () => {
              const maxDim = 0.3;
              const aspect = img.naturalWidth / img.naturalHeight;
              let w = maxDim;
              let h = maxDim / aspect;
              if (h > maxDim) { h = maxDim; w = maxDim * aspect; }
              const ann: ImageAnnotation = {
                id: uuidv4(), file_id: effectiveFileId, page: currentPage, type: 'image',
                x: 0.5 - w / 2, y: 0.5 - h / 2,
                width: w, height: h,
                dataUrl,
                rotation: 0,
              };
              onAnnotationCreated(ann);
            };
            img.src = dataUrl;
          };
          reader.readAsDataURL(blob);
          break;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isActive, effectiveFileId, onAnnotationCreated, currentPage]);

  /* ── Save PDF ────────────────────────────────────────────────────────────── */
  const savePdf = useCallback(async () => {
    if (!filePath || saving) return;
    setSaving(true);
    try {
      // 1. Persist pending annotations to DB (skip images — they're baked into PDF)
      if (vaultPath) {
        for (const ann of pendingAnnotations) {
          if (ann.type === 'image') continue;
          await window.electronAPI.saveAnnotation(vaultPath, ann);
        }
        // 2. Delete erased annotations from DB
        for (const id of deletedAnnotationIds) {
          await window.electronAPI.deleteAnnotation(vaultPath, id);
        }
      }

      // 3. Bake visual annotations into the PDF binary
      const allAnns = mergedAnnotations;
      let fileBytes: Uint8Array;
      try {
        fileBytes = await window.electronAPI.readFile(filePath);
      } catch (readErr) {
        console.error("[PDFViewer] Failed to read PDF for save:", readErr);
        setToastMessage("Save failed: could not read PDF file");
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
        return;
      }

      let pdfDoc;
      try {
        pdfDoc = await PDFDocument.load(fileBytes, {
          throwOnInvalidObject: false,
        });
      } catch (loadErr) {
        console.error("[PDFViewer] Failed to parse PDF for save:", loadErr);
        setToastMessage("Save failed: PDF may be corrupted");
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
        return;
      }

      const pages = pdfDoc.getPages();

      for (const ann of allAnns) {
        const pageIdx = ann.page - 1;
        if (pageIdx < 0 || pageIdx >= pages.length) continue;
        const pdfPage = pages[pageIdx];
        const { width: pw, height: ph } = pdfPage.getSize();

        if (ann.type === "highlight") {
          const hl = ann as HighlightAnnotation;
          const hex = hl.color.replace("#", "");
          const cr = parseInt(hex.substring(0, 2), 16) / 255;
          const cg = parseInt(hex.substring(2, 4), 16) / 255;
          const cb = parseInt(hex.substring(4, 6), 16) / 255;
          for (const r of hl.rects) {
            pdfPage.drawRectangle({
              x: r.x * pw,
              y: (1 - r.y) * ph - r.h * ph,
              width: r.w * pw,
              height: r.h * ph,
              color: rgb(cr, cg, cb),
              opacity: 0.4,
              blendMode: BlendMode.Multiply,
            });
          }
        } else if (ann.type === "draw") {
          const dr = ann as DrawAnnotation;
          if (dr.points.length < 2) continue;
          const hex = dr.color.replace("#", "");
          const cr = parseInt(hex.substring(0, 2), 16) / 255;
          const cg = parseInt(hex.substring(2, 4), 16) / 255;
          const cb = parseInt(hex.substring(4, 6), 16) / 255;
          const isFreehandHighlight = dr.strokeWidth >= 10;

          // Scale strokeWidth from CSS pixels to PDF points.
          // In the SVG overlay the stroke is in CSS pixels on a canvas of
          // (pageMeta.width * zoom) px.  In the PDF the same dimension is pw
          // points.  Dividing by the ratio keeps the visual size consistent.
          const cssPageWidth = (pageMeta?.width ?? pw) * zoom;
          const pdfStrokeWidth = dr.strokeWidth * (pw / cssPageWidth);

          // Build an SVG path string from the points.
          // pdf-lib's drawSvgPath uses the PDF coordinate system
          // (origin = bottom-left), and we pass x/y to position the origin.
          // So we build relative to (0,0) and use x/y offset = first point.
          const firstPt = dr.points[0];
          const originX = firstPt.x * pw;
          const originY = (1 - firstPt.y) * ph;
          let svgPath = "M 0 0";
          for (let i = 1; i < dr.points.length; i++) {
            const pt = dr.points[i];
            const dx = pt.x * pw - originX;
            // SVG y goes down, but pdf-lib flips it, so negate
            const dy = -(((1 - pt.y) * ph) - originY);
            svgPath += ` L ${dx} ${dy}`;
          }

          // Push graphics state, set round line cap & join
          pdfPage.pushOperators(
            pushGraphicsState(),
            setLineCap(LineCapStyle.Round),
            setLineJoin(LineJoinStyle.Round),
          );

          if (isFreehandHighlight) {
            // Create an ExtGState with transparency for the highlight effect
            const extGState = pdfDoc.context.obj({
              Type: 'ExtGState',
              CA: 0.4,  // stroke opacity
              ca: 0.4,  // fill opacity
              BM: 'Multiply',
            });
            const extGStateRef = pdfDoc.context.register(extGState);
            // Add the ExtGState to the page's resources
            const pageDict = pdfPage.node;
            let resources = pageDict.get(pdfDoc.context.obj('Resources') as any) as any;
            if (!resources) {
              resources = pageDict.lookup(pdfDoc.context.obj('Resources') as any) as any;
            }
            // Use a unique name for this ExtGState
            const gsName = `GS_HL_${ann.id.replace(/-/g, '').substring(0, 8)}`;
            pdfPage.node.setExtGState(
              pdfDoc.context.obj(gsName) as any,
              extGStateRef,
            );
            pdfPage.pushOperators(setGraphicsState(gsName));
          }

          pdfPage.drawSvgPath(svgPath, {
            x: originX,
            y: originY,
            borderColor: rgb(cr, cg, cb),
            borderWidth: pdfStrokeWidth,
            borderLineCap: LineCapStyle.Round,
          });

          pdfPage.pushOperators(popGraphicsState());
        } else if (ann.type === "image") {
          const img = ann as ImageAnnotation;
          if (!img.dataUrl) continue;
          try {
            // Decode base64 data URL
            const commaIdx = img.dataUrl.indexOf(',');
            if (commaIdx < 0) continue;
            const mime = img.dataUrl.substring(0, commaIdx).match(/data:([^;]+)/)?.[1] ?? '';
            const b64 = img.dataUrl.substring(commaIdx + 1);
            const binary = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

            let pdfImage;
            if (mime === 'image/png') {
              pdfImage = await pdfDoc.embedPng(bytes as any);
            } else if (mime === 'image/jpeg' || mime === 'image/jpg') {
              pdfImage = await pdfDoc.embedJpg(bytes as any);
            } else {
              continue; // unsupported format
            }

            // Clip image to page boundaries
            const clipX = Math.max(0, img.x);
            const clipY = Math.max(0, img.y);
            const clipW = Math.min(1, img.x + img.width) - clipX;
            const clipH = Math.min(1, img.y + img.height) - clipY;
            if (clipW <= 0 || clipH <= 0) continue;

            const imgW = clipW * pw;
            const imgH = clipH * ph;
            const imgX = clipX * pw;
            // Convert top-left normalized coords to pdf-lib bottom-left system
            const imgY = (1 - clipY) * ph - imgH;

            pdfPage.drawImage(pdfImage, {
              x: imgX,
              y: imgY,
              width: imgW,
              height: imgH,
            });
          } catch (err) {
            console.warn('[PDFViewer] Failed to embed image annotation:', err);
          }
        }
      }

      let savedBytes: Uint8Array;
      try {
        savedBytes = await pdfDoc.save();
      } catch (saveErr) {
        console.error("[PDFViewer] Failed to serialize PDF:", saveErr);
        setToastMessage("Save failed: could not serialize PDF");
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
        return;
      }

      try {
        await window.electronAPI.writeFile(filePath, new Uint8Array(savedBytes));
      } catch (writeErr) {
        console.error("[PDFViewer] Failed to write PDF:", writeErr);
        setToastMessage("Save failed: could not write PDF file");
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
        return;
      }

      // 4. Reindex PDF with annotation text.
      // Non-fatal: a reindex failure must never block the dirty-state clear.
      if (vaultPath) {
        try {
          await window.electronAPI.reindexPdf(
            vaultPath,
            filePath,
            effectiveFileId,
          );
        } catch (indexErr) {
          console.warn('[PDFViewer] Reindex after save failed (non-fatal):', indexErr);
        }
      }

      // 5. Clear pending state and reload from DB
      // Capture scroll position before reloading so we can restore it.
      // Also saves page-based offset as a fallback if page dimensions drift.
      if (scrollRef.current && perPageMeta.length > 0) {
        const scrollTop = scrollRef.current.scrollTop;
        pendingRestoreScrollRef.current = {
          pageNum: currentPage,
          offset: scrollTop - getPageTop(currentPage),
          rawScrollTop: scrollTop,
        };
      }
      setPendingAnnotations([]);
      setDeletedAnnotationIds(new Set());
      loadAnnotations();
      // Schedule the PDF reload on the next animation frame so the GPU has
      // time to release old canvas backing stores before new ones are
      // created.  This reduces the risk of GPU process crashes during the
      // rapid create/destroy cycle of a save-triggered reload.
      requestAnimationFrame(() => {
        setPdfLoadNonce((n) => n + 1);
      });
    } catch (err) {
      console.error("[PDFViewer] Save failed", err);
      setToastMessage("Save failed: unexpected error");
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => setToastMessage(null), 5000);
    } finally {
      setSaving(false);
    }
  }, [
    filePath,
    saving,
    vaultPath,
    pendingAnnotations,
    deletedAnnotationIds,
    mergedAnnotations,
    effectiveFileId,
    loadAnnotations,
    pageMeta,
    zoom,
    currentPage,
    getPageTop,
    perPageMeta,
  ]);

  /* ── PDF text search ──────────────────────────────────────────────────────── */

  // Extract text from all pages when search is opened
  useEffect(() => {
    if (!showSearch || !pdf || pageTextsRef.current.size === numPages) return;
    let cancelled = false;
    (async () => {
      const texts = new Map<number, { items: string[]; fullText: string }>();
      for (let i = 1; i <= numPages; i++) {
        if (cancelled) return;
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const items = content.items
          .filter((item: any) => "str" in item)
          .map((item: any) => item.str as string);
        texts.set(i, { items, fullText: items.join("") });
      }
      if (!cancelled) pageTextsRef.current = texts;
      // trigger match recomputation
      if (!cancelled) setSearchQuery((q) => q);
    })();
    return () => { cancelled = true; };
  }, [showSearch, pdf, numPages]);

  // Clear cached page texts when PDF changes
  useEffect(() => {
    pageTextsRef.current = new Map();
  }, [filePath, pdfLoadNonce]);

  // Find matches when query changes
  const doSearch = useCallback((query: string) => {
    if (!query) { setSearchMatches([]); return; }
    const lowerQ = query.toLowerCase();
    const matches: Array<{ page: number; indexInPage: number }> = [];
    for (let p = 1; p <= numPages; p++) {
      const info = pageTextsRef.current.get(p);
      if (!info) continue;
      const lowerText = info.fullText.toLowerCase();
      let idx = 0;
      let matchIndex = 0;
      while ((idx = lowerText.indexOf(lowerQ, idx)) !== -1) {
        matches.push({ page: p, indexInPage: matchIndex });
        idx += lowerQ.length;
        matchIndex++;
      }
    }
    setSearchMatches(matches);
    // Pick the first match at or after the current viewport position
    if (matches.length > 0) {
      const viewPage = currentPage;
      let startIdx = matches.findIndex((m) => m.page >= viewPage);
      if (startIdx < 0) startIdx = 0; // wrap to beginning if all matches are before
      setCurrentMatchIdx(startIdx);
      lastScrolledMatchRef.current = -1;
      prevScrolledForIdx.current = -1;
    }
  }, [numPages, currentPage]);

  // Run search whenever query changes
  useEffect(() => { doSearch(searchQuery); }, [searchQuery, doSearch]);

  // Scroll to current match's page when the user navigates to a new match.
  // We track lastScrolledMatchRef so we only scroll on actual navigation,
  // not when visibleRange or renderNonce change (which would lock scrolling).
  useEffect(() => {
    if (searchMatches.length === 0 || !scrollRef.current || perPageMeta.length === 0) return;
    if (lastScrolledMatchRef.current === currentMatchIdx) return;
    lastScrolledMatchRef.current = currentMatchIdx;
    const match = searchMatches[currentMatchIdx];
    if (!match) return;
    const el = scrollRef.current;
    const target = getPageTop(match.page);
    // Scroll to top-of-page so the text layer is guaranteed to render;
    // applySearchHighlights will then refine to the exact match position.
    el.scrollTop = target;
  }, [currentMatchIdx, searchMatches, perPageMeta, getPageTop]);

  // Apply CSS Custom Highlight API to visible text layers
  const applySearchHighlights = useCallback(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cssHighlights = (CSS as any).highlights;
    if (!cssHighlights) return;
    cssHighlights.delete("pdf-search");
    cssHighlights.delete("pdf-search-current");
    if (!showSearch || !searchQuery || searchMatches.length === 0) return;

    const container = scrollRef.current;
    if (!container) return;
    const lowerQ = searchQuery.toLowerCase();
    const allRanges: Range[] = [];
    const currentRanges: Range[] = [];

    // Determine which match index is current for each page
    let matchCounter = 0;
    const pageMatchOffsets = new Map<number, number>(); // page -> global offset of first match on this page
    for (let p = 1; p <= numPages; p++) {
      pageMatchOffsets.set(p, matchCounter);
      const info = pageTextsRef.current.get(p);
      if (!info) continue;
      const lowerText = info.fullText.toLowerCase();
      let idx = 0;
      while ((idx = lowerText.indexOf(lowerQ, idx)) !== -1) {
        matchCounter++;
        idx += lowerQ.length;
      }
    }

    // Find all mounted page wrappers in the scroll container.  Only pages
    // inside the virtualised window exist in the DOM, so read the page number
    // from data-page-number instead of relying on sibling index.
    const scrollInner = container.querySelector(".pdf-scroll-inner");
    if (!scrollInner) return;
    const pageWrappers = Array.from(
      scrollInner.querySelectorAll<HTMLElement>(".pdf-page-wrapper[data-page-number]"),
    );

    for (const wrapper of pageWrappers) {
      const pageNum = Number(wrapper.dataset.pageNumber);
      if (!Number.isFinite(pageNum) || pageNum < 1) continue;
      const info = pageTextsRef.current.get(pageNum);
      if (!info) continue;
      const textLayer = wrapper.querySelector(".textLayer");
      if (!textLayer) continue;

      // Get all text spans
      const spans = Array.from(textLayer.querySelectorAll("span"))
        .filter((s) => !s.querySelector("span") && s.textContent);

      // Map character positions to spans
      let charPos = 0;
      const spanMap: Array<{ node: Text; start: number; end: number }> = [];
      for (const span of spans) {
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        let textNode: Text | null;
        while ((textNode = walker.nextNode() as Text | null)) {
          const len = textNode.textContent?.length || 0;
          if (len > 0) {
            spanMap.push({ node: textNode, start: charPos, end: charPos + len });
            charPos += len;
          }
        }
      }

      // Find matches on this page and create ranges
      const lowerText = info.fullText.toLowerCase();
      let searchIdx = 0;
      let localMatchIdx = 0;
      const globalOffset = pageMatchOffsets.get(pageNum) ?? 0;

      while ((searchIdx = lowerText.indexOf(lowerQ, searchIdx)) !== -1) {
        const matchStart = searchIdx;
        const matchEnd = searchIdx + lowerQ.length;
        const globalIdx = globalOffset + localMatchIdx;

        // Find the spans covering this match
        for (const sm of spanMap) {
          const rangeStart = Math.max(matchStart, sm.start);
          const rangeEnd = Math.min(matchEnd, sm.end);
          if (rangeStart >= rangeEnd) continue;

          try {
            const range = document.createRange();
            range.setStart(sm.node, rangeStart - sm.start);
            range.setEnd(sm.node, rangeEnd - sm.start);
            allRanges.push(range);
            if (globalIdx === currentMatchIdx) {
              currentRanges.push(range);
            }
          } catch {
            /* offset out of bounds — skip */
          }
        }
        searchIdx += lowerQ.length;
        localMatchIdx++;
      }
    }

    if (allRanges.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cssHighlights.set("pdf-search", new (window as any).Highlight(...allRanges));
    }
    if (currentRanges.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      cssHighlights.set("pdf-search-current", new (window as any).Highlight(...currentRanges));
    }
  }, [showSearch, searchQuery, searchMatches, currentMatchIdx, numPages]);

  // Re-apply highlights when search state or visible range changes
  useEffect(() => {
    if (highlightTimeoutRef.current) clearTimeout(highlightTimeoutRef.current);
    highlightTimeoutRef.current = setTimeout(applySearchHighlights, 150);
    return () => { if (highlightTimeoutRef.current) clearTimeout(highlightTimeoutRef.current); };
  }, [applySearchHighlights, visibleRange, renderNonce]);

  // After highlights are applied for a NEW match navigation, scroll to the
  // precise position within the page. We use a separate effect so the scroll
  // only fires when the user navigates matches, not on every visibleRange tick.
  const prevScrolledForIdx = useRef<number>(-1);
  useEffect(() => {
    if (searchMatches.length === 0 || !scrollRef.current || !pageMeta) return;
    if (prevScrolledForIdx.current === currentMatchIdx) return;
    // Wait for text layer to render & highlights to be applied, then scroll
    const timer = setTimeout(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cssHighlights = (CSS as any).highlights;
      if (!cssHighlights) return;
      const currentHL = cssHighlights.get("pdf-search-current");
      if (!currentHL || !scrollRef.current) return;
      // Get the first range from the current highlight
      const ranges = Array.from(currentHL.values()) as Range[];
      if (ranges.length === 0) return;
      const rect = ranges[0].getBoundingClientRect();
      const el = scrollRef.current;
      const containerRect = el.getBoundingClientRect();
      // Only scroll if the match is outside the visible viewport
      if (rect.top >= containerRect.top && rect.bottom <= containerRect.bottom) {
        prevScrolledForIdx.current = currentMatchIdx;
        return;
      }
      const relativeTop = rect.top - containerRect.top + el.scrollTop;
      el.scrollTop = Math.max(0, relativeTop - el.clientHeight / 2 + rect.height / 2);
      prevScrolledForIdx.current = currentMatchIdx;
    }, 200);
    return () => clearTimeout(timer);
  }, [currentMatchIdx, searchMatches, pageMeta, visibleRange]);

  // Clean up highlights when search is dismissed
  useEffect(() => {
    if (!showSearch) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CSS as any).highlights?.delete("pdf-search");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (CSS as any).highlights?.delete("pdf-search-current");
    }
  }, [showSearch]);

  // Search navigation helpers
  const searchNext = useCallback(() => {
    if (searchMatches.length === 0) return;
    // Reset scroll tracking so the new match gets scrolled to
    lastScrolledMatchRef.current = -1;
    prevScrolledForIdx.current = -1;
    setCurrentMatchIdx((prev) => (prev + 1) % searchMatches.length);
  }, [searchMatches.length]);

  const searchPrev = useCallback(() => {
    if (searchMatches.length === 0) return;
    lastScrolledMatchRef.current = -1;
    prevScrolledForIdx.current = -1;
    setCurrentMatchIdx((prev) => (prev - 1 + searchMatches.length) % searchMatches.length);
  }, [searchMatches.length]);

  const closeSearch = useCallback(() => {
    setShowSearch(false);
    setSearchQuery("");
    setSearchMatches([]);
    setCurrentMatchIdx(0);
    lastScrolledMatchRef.current = -1;
    prevScrolledForIdx.current = -1;
  }, []);

  const scrollToPage = useCallback((page: number) => {
    if (!scrollRef.current || perPageMeta.length === 0) return;
    const target = getPageTop(page);
    scrollRef.current.scrollTop = target;
  }, [perPageMeta, getPageTop]);

  const reloadPdf = useCallback((opts?: { preserveView?: boolean; forceDiskRead?: boolean }) => {
    if (opts?.preserveView && scrollRef.current && perPageMeta.length > 0) {
      const scrollTop = scrollRef.current.scrollTop;
      pendingRestoreScrollRef.current = {
        pageNum: currentPage,
        offset: scrollTop - getPageTop(currentPage),
        rawScrollTop: scrollTop,
      };
    }
    if (opts?.forceDiskRead) {
      setAnnotations([]);
      setPendingAnnotations([]);
      setDeletedAnnotationIds(new Set());
    }
    setPdfLoadNonce((n) => n + 1);
  }, [filePath, currentPage, getPageTop, perPageMeta]);

  const handleRotate = useCallback(() => {
    setRotation((r) => (r + 90) % 360);
  }, []);

  const handleRotateCcw = useCallback(() => {
    setRotation((r) => (r - 90 + 360) % 360);
  }, []);

  /* ── Escape / keyboard shortcuts ─────────────────────────────────────────── */
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Don't intercept shortcuts when user is typing in an input/textarea
      const active = document.activeElement;
      const isTyping = active && (
        active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        (active as HTMLElement).isContentEditable
      );

      if (e.key === "Escape") {
        if (pageCtxMenu) { setPageCtxMenu(null); return; }
        if (showSearch) { closeSearch(); return; }
        if (!isTyping) setActiveTool("none");
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        if (!showSearch) {
          setShowSearch(true);
        }
        // Always focus the search input, whether new or already open
        setTimeout(() => searchInputRef.current?.focus(), 50);
      }
      if (!isTyping && !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        savePdf();
      }
      if (!isTyping && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
        e.preventDefault();
        if (e.shiftKey) {
          handleRotate();
        } else {
          reloadPdf({ preserveView: true, forceDiskRead: true });
        }
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [savePdf, showSearch, closeSearch, pageCtxMenu, reloadPdf]);

  /* ── Right-click context menu on PDF pages ─────────────────────────────── */
  const onPageContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setPageCtxMenu({ x: e.clientX, y: e.clientY });
  }, []);

  /* ── Grab-to-pan (drag to scroll when zoomed in) ─────────────────────────── */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onPointerDown = (e: PointerEvent) => {
      // Middle-click always pans; left-click pans only with "none" tool
      // and only on the background / scroll area (not on text or annotations)
      const isMiddle = e.button === 1;
      const isLeftOnBg =
        e.button === 0 &&
        activeTool === "none" &&
        (e.target === el || (e.target as HTMLElement).classList?.contains("pdf-scroll-inner"));
      if (!isMiddle && !isLeftOnBg) return;

      e.preventDefault();
      isPanning.current = true;
      panStart.current = {
        x: e.clientX,
        y: e.clientY,
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
      };
      el.style.cursor = "grabbing";
      el.setPointerCapture(e.pointerId);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isPanning.current) return;
      const dx = e.clientX - panStart.current.x;
      const dy = e.clientY - panStart.current.y;
      el.scrollLeft = panStart.current.scrollLeft - dx;
      el.scrollTop = panStart.current.scrollTop - dy;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!isPanning.current) return;
      isPanning.current = false;
      el.style.cursor = "";
      el.releasePointerCapture(e.pointerId);
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerUp);
    return () => {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerUp);
    };
  }, [activeTool]);

  /* ── Touchpad pinch-to-zoom ──────────────────────────────────────────────── */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    let pendingDelta = 0;
    let rafId: number | null = null;

    const applyZoom = () => {
      rafId = null;
      if (pendingDelta === 0) return;
      const delta = pendingDelta;
      pendingDelta = 0;
      // Multiplicative zoom: each unit of delta scales by ~1%
      // This gives smooth, proportional zooming at any zoom level
      setZoom((prev) => {
        const factor = Math.pow(1.01, -delta);
        return Math.min(4, Math.max(0.25, prev * factor));
      });
    };

    const handler = (e: WheelEvent) => {
      // Trackpad pinch gestures fire as wheel events with ctrlKey set
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      // Clamp per-event delta to avoid huge jumps from discrete mouse wheels
      const clamped = Math.max(-15, Math.min(15, e.deltaY));
      pendingDelta += clamped;
      if (rafId === null) {
        rafId = requestAnimationFrame(applyZoom);
      }
    };

    el.addEventListener("wheel", handler, { passive: false });
    return () => {
      el.removeEventListener("wheel", handler);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  /* ── Scroll-based virtualization + page tracking ──────────────────────────── */
  const prevZoomRef = useRef(zoom);
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;

  /* ── Synchronously correct scroll + visible range on zoom (before paint) ─── */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !pageMeta || prevZoomRef.current === zoom) return;
    const prevZoom = prevZoomRef.current;
    prevZoomRef.current = zoom;

    // Proportionally scale scroll position so the same content stays in view
    const ratio = zoom / prevZoom;
    const scrollTop = el.scrollTop * ratio;
    el.scrollTop = scrollTop;

    // Update visible range in the same synchronous flush
    const viewportH = el.clientHeight;
    if (cumulativeOffsets.length < 2 || viewportH <= 0) return;
    setVisibleRange(getVisibleRange(scrollTop, viewportH));
  }, [zoom, pageMeta, cumulativeOffsets, getVisibleRange]);

  /* ── Scroll-based virtualization + page tracking ──────────────────────────── */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pageMeta) return;

    let rafId: number | null = null;

    const computeRange = () => {
      rafId = null;
      const scrollTop = el.scrollTop;
      const viewportH = el.clientHeight;
      // Skip when hidden (display:none) or no page data yet
      if (viewportH <= 0 || cumulativeOffsets.length < 2) return;

      // Continuously save scroll position
      savedScrollTopRef.current = scrollTop;

      // Current page = which page is at the center of the viewport
      const centerY = scrollTop + viewportH / 2;
      setCurrentPage(getPageAtOffset(centerY));

      const [first, last] = getVisibleRange(scrollTop, viewportH);
      setVisibleRange((prev) =>
        prev[0] === first && prev[1] === last ? prev : [first, last],
      );
    };

    // Throttle to one range computation per animation frame; without this a
    // fast wheel/trackpad scroll fires dozens of state updates per frame.
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(computeRange);
    };

    computeRange();
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [pageMeta, cumulativeOffsets, getPageAtOffset, getVisibleRange]);

  /* ── Scroll to current page when rotation changes ─────────────────────────── */
  const rotationRef = useRef(rotation);
  useEffect(() => {
    if (rotation === rotationRef.current) return;
    rotationRef.current = rotation;
    if (scrollRef.current && perPageMeta.length > 0) {
      scrollRef.current.scrollTop = getPageTop(currentPage);
    }
  }, [rotation, currentPage, zoom, pageMeta]);

  /* ── Refit scale when the container width changes ─────────────────────────
     Rebuilds page dimensions only when the real layout width changes.  The old
     implementation re-fetched every page whenever the tab went hidden→visible,
     which stalled large documents for seconds on every tab switch. */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pdf || loading) return;

    const rebuildForWidth = async (containerW: number) => {
      const token = ++layoutRebuildTokenRef.current;
      lastLayoutWidthRef.current = containerW;

      try {
        const page1 = await pdf.getPage(1);
        const vp1 = page1.getViewport({ scale: 1 });
        const newBase = (containerW - 32) / vp1.width;
        if (!Number.isFinite(newBase) || newBase <= 0) return;
        // Sub-pixel width changes don't justify a full metadata rebuild.
        if (Math.abs(newBase - baseScaleRef.current) < 0.001) return;

        const vp = page1.getViewport({ scale: newBase });
        const page1Meta: PageMeta = {
          width: Math.floor(vp.width),
          height: Math.floor(vp.height),
        };
        const allMeta = await buildPageMeta(
          pdf,
          pdf.numPages,
          newBase,
          page1Meta,
          () => layoutRebuildTokenRef.current !== token,
        );
        if (layoutRebuildTokenRef.current !== token || !allMeta) return;

        baseScaleRef.current = newBase;
        setPageMeta(page1Meta);
        setPerPageMeta(allMeta);

        // Restore saved scroll position after pageMeta update triggers layout.
        requestAnimationFrame(() => {
          if (savedScrollTopRef.current != null && scrollRef.current) {
            scrollRef.current.scrollTop = savedScrollTopRef.current;
          }
          setRenderNonce((n) => n + 1);
        });
      } catch (err) {
        console.error("[PDFViewer] layout rebuild failed", err);
      }
    };

    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 0 || h <= 0) return;
      const prevW = lastLayoutWidthRef.current;
      // Ignore sub-pixel jitter and the ~15px scrollbar toggle that happens
      // when zooming across the fit-to-width threshold; otherwise refitting
      // could oscillate (wider page → scrollbar → refit narrower → …).
      const delta = Math.abs(w - prevW);
      const relative = prevW > 0 ? delta / prevW : 1;
      if (prevW > 0 && delta < 24 && relative < 0.02) return;
      void rebuildForWidth(w);
    });

    ro.observe(el);
    return () => {
      ro.disconnect();
      // Invalidate any in-flight rebuild so its results are ignored.
      layoutRebuildTokenRef.current++;
    };
  }, [pdf, loading]);

  /* ── Re-render canvases when window regains focus / becomes visible ───────
     Chromium (and Electron) may discard GPU-backed canvas bitmaps when the
     window is minimised, occluded, or idle for a while.  When the user comes
     back, those canvases appear blank.  Bumping renderNonce forces every
     visible PDFPage to re-paint. ──────────────────────────────────────────── */
  useEffect(() => {
    const repaintCanvases = () => {
      // Only repaint the active tab; hidden PDF tabs stay mounted but must
      // not thrash every page canvas on window focus.
      if (!isActiveRef.current) return;
      // Only repaint when the page is actually visible
      if (document.visibilityState === "visible") {
        setRenderNonce((n) => n + 1);
      }
    };

    document.addEventListener("visibilitychange", repaintCanvases);
    window.addEventListener("focus", repaintCanvases);
    return () => {
      document.removeEventListener("visibilitychange", repaintCanvases);
      window.removeEventListener("focus", repaintCanvases);
    };
  }, []);

  /* ── Build page list with virtualization ──────────────────────────────────── */
  const pageList = useMemo(() => {
    if (!pdf || perPageMeta.length === 0 || cumulativeOffsets.length < 2) {
      return null;
    }
    const scale = baseScaleRef.current * zoom;
    const lo = Math.max(1, Math.min(visibleRange[0], numPages));
    const hi = Math.max(lo, Math.min(visibleRange[1], numPages));
    const totalHeight = cumulativeOffsets[cumulativeOffsets.length - 1] ?? 0;
    const items: React.ReactNode[] = [];

    // Top spacer stands in for every off-screen page before the window.
    const topHeight = cumulativeOffsets[lo - 1] ?? 0;
    if (topHeight > 0) {
      items.push(
        <div
          key="pdf-top-spacer"
          style={{ height: topHeight, flexShrink: 0, width: 1 }}
        />,
      );
    }

    for (let pageNum = lo; pageNum <= hi; pageNum++) {
      const pgSize = getPageCssSize(pageNum);
      items.push(
        <PDFPage
          key={`${filePath}-${pageNum}`}
          pdf={pdf}
          pageNum={pageNum}
          scale={scale}
          cssWidth={pgSize.w}
          cssHeight={pgSize.h}
          activeTool={activeTool}
          highlightColor={hlColor}
          fileId={effectiveFileId}
          vaultPath={vaultPath ?? ""}
          annotations={mergedAnnotations}
          onAnnotationCreated={onAnnotationCreated}
          onAnnotationDeleted={onAnnotationDeleted}
          onAnnotationUpdated={onAnnotationUpdated}
          fontSize={fontSize}
          textColor={textColor}
          zoom={zoom}
          renderNonce={renderNonce}
          currentPageRef={currentPageRef}
          rotation={rotation}
        />,
      );
    }

    // Bottom spacer stands in for every off-screen page after the window.
    const renderedEnd = cumulativeOffsets[hi] ?? totalHeight;
    const bottomHeight = Math.max(0, totalHeight - renderedEnd);
    if (bottomHeight > 0) {
      items.push(
        <div
          key="pdf-bottom-spacer"
          style={{ height: bottomHeight, flexShrink: 0, width: 1 }}
        />,
      );
    }

    return items;
  }, [
    pdf,
    perPageMeta,
    zoom,
    rotation,
    numPages,
    getPageCssSize,
    visibleRange,
    cumulativeOffsets,
    filePath,
    activeTool,
    hlColor,
    effectiveFileId,
    vaultPath,
    mergedAnnotations,
    onAnnotationCreated,
    onAnnotationDeleted,
    onAnnotationUpdated,
    fontSize,
    textColor,
    renderNonce,
    currentPageRef,
  ]);

  /* ── Render ──────────────────────────────────────────────────────────────── */
  return (
    <div
      ref={containerRef}
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "#141414",
        position: "relative",
      }}
    >
      <PDFToolbar
        activeTool={activeTool}
        onToolChange={setActiveTool}
        highlightColor={hlColor}
        onColorChange={setHlColor}
        zoomLevel={zoom}
        onZoomChange={setZoom}
        onSave={savePdf}
        saving={saving}
        currentPage={currentPage}
        numPages={numPages}
        fontSize={fontSize}
        onFontSizeChange={setFontSize}
        textColor={textColor}
        onTextColorChange={setTextColor}
        onPageChange={scrollToPage}
        onSearchToggle={() => { setShowSearch((s) => !s); setTimeout(() => searchInputRef.current?.focus(), 50); }}
        onRotate={handleRotate}
        onRotateCcw={handleRotateCcw}
        onAddImage={onAddImage}
      />

      {/* ── Toast notification ── */}
      {toastMessage && (
        <div
          style={{
            position: 'absolute',
            top: 52,
            right: 16,
            background: '#1e1e1e',
            border: '1px solid #3a3a3a',
            borderRadius: '8px',
            padding: '8px 14px',
            boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
            zIndex: 1100,
            animation: 'fadeInOut 5s ease-in-out forwards',
          }}
        >
          <span style={{ color: '#4ade80', fontSize: '12px', fontWeight: 500 }}>{toastMessage}</span>
        </div>
      )}

      {/* ── PDF Search Bar ── */}
      {showSearch && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            padding: "6px 12px",
            background: "#1e1e1e",
            borderBottom: "1px solid #2a2a2a",
            flexShrink: 0,
          }}
        >
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); lastScrolledMatchRef.current = -1; prevScrolledForIdx.current = -1; }}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.shiftKey ? searchPrev() : searchNext(); e.preventDefault(); }
              if (e.key === "Escape") { closeSearch(); e.preventDefault(); }
              e.stopPropagation();
            }}
            placeholder="Find in PDF…"
            autoFocus
            className="bg-[#2a2a2a] text-[#e4e4e4] text-xs border border-[#444] rounded px-2 py-1 outline-none focus:border-[#4a9eff] w-52"
          />
          <span className="text-xs text-[#8a8a8a] select-none min-w-[60px]">
            {searchQuery
              ? searchMatches.length > 0
                ? `${currentMatchIdx + 1} of ${searchMatches.length}`
                : "No results"
              : ""}
          </span>
          <button
            type="button"
            onClick={searchPrev}
            disabled={searchMatches.length === 0}
            className="h-6 w-6 flex items-center justify-center rounded text-[#8a8a8a] hover:bg-[#2a2a2a] hover:text-[#d4d4d4] transition-colors disabled:opacity-30"
            title="Previous (Shift+Enter)"
          >
            ▲
          </button>
          <button
            type="button"
            onClick={searchNext}
            disabled={searchMatches.length === 0}
            className="h-6 w-6 flex items-center justify-center rounded text-[#8a8a8a] hover:bg-[#2a2a2a] hover:text-[#d4d4d4] transition-colors disabled:opacity-30"
            title="Next (Enter)"
          >
            ▼
          </button>
          <button
            type="button"
            onClick={closeSearch}
            className="h-6 w-6 flex items-center justify-center rounded text-[#8a8a8a] hover:bg-[#2a2a2a] hover:text-[#d4d4d4] transition-colors"
            title="Close (Escape)"
          >
            ✕
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        style={{
          flex: 1,
          overflowY: "auto",
          overflowX: "auto",
          background: "#141414",
          position: "relative",
        }}
      >
        {loading && (
          <div className="flex items-center justify-center h-full">
            <div className="text-[#6e6e6e] text-sm animate-pulse">
              Loading PDF…
            </div>
          </div>
        )}
        {error && (
          <div className="flex items-center justify-center h-full">
            <div className="text-red-400 text-sm max-w-xs text-center">
              Failed to load PDF:
              <br />
              <span className="text-[#8a8a8a] text-xs">{error}</span>
            </div>
          </div>
        )}
        {!loading && !error && (
          <div
            className="pdf-scroll-inner"
            onContextMenu={onPageContextMenu}
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              padding: "16px",
              minHeight: "100%",
              minWidth: "fit-content",
            }}
          >
            {pageList}
          </div>
        )}
        {!loading && !error && (
          <FloatingActionBar
            containerRef={scrollRef as React.RefObject<HTMLElement>}
            currentPage={currentPage}
            filePath={filePath}
            fileId={effectiveFileId}
            vaultPath={vaultPath ?? ""}
            highlightColor={hlColor}
            onHighlightColorChange={setHlColor}
            onAnnotationCreated={onAnnotationCreated}
            annotations={mergedAnnotations}
            onAnnotationDeleted={onAnnotationDeleted}
          />
        )}

        {/* ── Page context menu ── */}
        {pageCtxMenu && (
          <div
            ref={clampMenuRef}
            style={{
              position: 'fixed',
              top: pageCtxMenu.y,
              left: pageCtxMenu.x,
              zIndex: 9998,
              background: '#2d2d2d',
              border: '1px solid #444',
              borderRadius: '6px',
              padding: '4px 0',
              boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
              minWidth: '180px',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {(() => {
              const sel = window.getSelection();
              const hasText = sel && !sel.isCollapsed && sel.rangeCount > 0;
              const sep = <div style={{ height: 1, background: '#3a3a3a', margin: '4px 0' }} />;
              const item = (label: string, icon: React.ReactNode, onClick: () => void) => (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setPageCtxMenu(null); onClick(); }}
                  className="w-full text-left px-3 py-1.5 text-xs hover:bg-[#3a3a3a] transition-colors flex items-center gap-2"
                  style={{ color: '#d4d4d4' }}
                >
                  {icon}
                  {label}
                </button>
              );
              const items: React.ReactNode[] = [];
              if (hasText) {
                items.push(item('Copy', <Copy size={12} />, () => { document.execCommand('copy'); }));
                items.push(item('Highlight', <Highlighter size={12} />, () => {
                  const build = buildHighlightFromSelection(effectiveFileId, hlColor);
                  if (build) for (const b of build) onAnnotationCreated(b.annotation);
                }));
                items.push(item('Send to AI', <Send size={12} />, () => {
                  window.dispatchEvent(new CustomEvent('openai:chat', { detail: { text: sel!.toString() } }));
                }));
                items.push(item('Save to Note', <StickyNote size={12} />, () => {
                  setNotePickerPos({ top: pageCtxMenu.y, left: pageCtxMenu.x });
                }));
                items.push(item('Search vault…', <SearchIcon size={12} />, () => {
                  window.dispatchEvent(new CustomEvent('spotlight:open', { detail: { query: sel!.toString() } }));
                }));
                items.push(sep);
              }
              items.push(item('Take screenshot', <Camera size={12} />, () => {
                setTimeout(() => window.electronAPI.triggerScreenshot(), 50);
              }));
              items.push(item('Open in new window', <ExternalLink size={12} />, () => {
                void window.electronAPI.openNewWindow(filePath, 'pdf', vaultPath ?? null);
              }));
              return items;
            })()}
          </div>
        )}

        {/* ── Note picker popover for "Save to Note" ── */}
        {notePickerPos && (
          <div
            style={{
              position: 'fixed',
              top: notePickerPos.top,
              left: notePickerPos.left,
              zIndex: 10000,
            }}
          >
            <NotePickerPopover
              vaultPath={vaultPath ?? ''}
              sourceSubject={null}
              selectedText={window.getSelection()?.toString() ?? ''}
              sourceFile={filePath}
              sourcePage={currentPage}
              onSaved={() => {
                setNotePickerPos(null);
                window.dispatchEvent(new CustomEvent('noteSavedToast', { detail: { noteTitle: '' } }));
              }}
              onDeleted={() => setNotePickerPos(null)}
              onClose={() => setNotePickerPos(null)}
            />
          </div>
        )}
      </div>
    </div>
  );
};