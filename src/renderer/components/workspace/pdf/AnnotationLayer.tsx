import React, { useState, useEffect, useCallback, useRef } from 'react';
import { v4 as uuidv4 } from 'uuid';
import type {
  Annotation,
  HighlightAnnotation,
  StickyAnnotation,
  DrawAnnotation,
  TextboxAnnotation,
  ImageAnnotation,
} from '../../../../shared/types';
import type { PDFTool } from './PDFToolbar';

type Props = {
  activeTool:          PDFTool;
  highlightColor:      string;
  fileId:              string;
  page:                number;
  vaultPath:           string;
  cssWidth:            number;
  cssHeight:           number;
  wrapperRef:          React.RefObject<HTMLDivElement>;
  annotations:         Annotation[];
  onAnnotationCreated: (ann: Annotation) => void;
  onAnnotationDeleted: (annId: string) => void;
  onAnnotationUpdated: (ann: Annotation) => void;
  fontSize:            number;
  textColor:           string;
  zoom:                number;
};

type StickyPopover = { id: string | null; x: number; y: number; content: string };

/**
 * Renders annotation elements as DIRECT children of the page wrapper
 * (React Fragment — no container div that could block text selection).
 * All coordinates stored normalized (0-1).
 */
export const AnnotationLayer: React.FC<Props> = ({
  activeTool,
  highlightColor,
  fileId,
  page,
  vaultPath,
  cssWidth,
  cssHeight,
  wrapperRef,
  annotations,
  onAnnotationCreated,
  onAnnotationDeleted,
  onAnnotationUpdated,
  fontSize: propFontSize,
  textColor: propTextColor,
  zoom: propZoom,
}) => {
  const [newHighlights, setNewHighlights] = useState<HighlightAnnotation[]>([]);
  const [newDrawings, setNewDrawings]     = useState<DrawAnnotation[]>([]);
  const [popover, setPopover]             = useState<StickyPopover | null>(null);
  const [textboxEdit, setTextboxEdit]     = useState<{ x: number; y: number; content: string } | null>(null);

  // ID of textbox currently being edited (existing annotation)
  const [editingTextboxId, setEditingTextboxId] = useState<string | null>(null);
  const [editingTextboxContent, setEditingTextboxContent] = useState('');
  const [editingTextboxColor, setEditingTextboxColor] = useState('#ffffff');
  const [editingTextboxFontSize, setEditingTextboxFontSize] = useState(14);

  // ID of sticky note being edited
  const [editingStickyId, setEditingStickyId] = useState<string | null>(null);

  // Color picker popup for textbox editing
  const [showEditColorPicker, setShowEditColorPicker] = useState(false);

  // ── Image selection state ───────────────────────────────────────────────
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);

  // Resize drag state for images
  const resizeRef = useRef<{
    id: string;
    handle: 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w';
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    origW: number;
    origH: number;
  } | null>(null);

  // ── Selected highlight state ────────────────────────────────────────────
  const [selectedHighlightId, setSelectedHighlightId] = useState<string | null>(null);
  const [showHlColorPicker, setShowHlColorPicker] = useState(false);

  // ── Selected draw (freehand highlight) state ───────────────────────────
  const [selectedDrawId, setSelectedDrawId] = useState<string | null>(null);
  const [showDrawColorPicker, setShowDrawColorPicker] = useState(false);

  const highlightPickerColors = [
    { label: 'Yellow', value: '#fde68a' },
    { label: 'Green',  value: '#a7f3d0' },
    { label: 'Pink',   value: '#fbb6ce' },
    { label: 'Blue',   value: '#93c5fd' },
  ];

  // Dismiss highlight/draw/image selection when tool changes away from 'none'
  useEffect(() => {
    if (activeTool !== 'none') {
      setSelectedHighlightId(null);
      setShowHlColorPicker(false);
      setSelectedDrawId(null);
      setShowDrawColorPicker(false);
      setSelectedImageId(null);
    }
  }, [activeTool]);

  // Dismiss image selection on outside click or Escape
  useEffect(() => {
    if (!selectedImageId) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      let el: HTMLElement | null = target;
      while (el) {
        if (el.getAttribute && el.getAttribute('data-img-id')) return;
        el = el.parentElement;
      }
      setSelectedImageId(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedImageId(null);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [selectedImageId]);

  // Drag state for annotations
  const dragAnn = useRef<{ id: string; type: 'sticky' | 'textbox' | 'image'; startX: number; startY: number; origX: number; origY: number; page?: number } | null>(null);

  // Refs to always have the latest text color / font size
  const textColorRef = useRef(propTextColor);
  const fontSizeRef  = useRef(propFontSize);
  useEffect(() => { textColorRef.current = propTextColor; }, [propTextColor]);
  useEffect(() => { fontSizeRef.current  = propFontSize; },  [propFontSize]);

  // ── Draw state ──────────────────────────────────────────────────────────
  const [drawing, setDrawing]             = useState(false);
  const [drawPoints, setDrawPoints]       = useState<Array<{ x: number; y: number }>>([]); 
  const drawRef                           = useRef(false);

  // ── Freehand-highlight drag state (for non-text areas) ──────────────────
  const [hlDrawing, setHlDrawing]         = useState(false);
  const hlDrawRef                         = useRef(false);
  const [hlDrawPoints, setHlDrawPoints]   = useState<Array<{ x: number; y: number }>>([]);

  /* ══════════════════════════════════════════════════════════════════════════
     HIGHLIGHT TOOL
  ══════════════════════════════════════════════════════════════════════════ */
  const handleMouseUp = useCallback(() => {
    if (activeTool !== 'highlight') return;

    // First try text-based highlight
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0) {
      const text = sel.toString().trim();
      if (text && wrapperRef.current) {
        const wrapRect = wrapperRef.current.getBoundingClientRect();
        const range    = sel.getRangeAt(0);
        const ancestor = range.commonAncestorContainer;
        const within   = wrapperRef.current === ancestor
          || wrapperRef.current.contains(
            ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentNode as Node : ancestor,
          );
        if (within) {
          const wrapW = wrapRect.width || 1;
          const wrapH = wrapRect.height || 1;
          const rects = Array.from(range.getClientRects())
            .filter(r => r.width > 0 && r.height > 0)
            .map(r => ({
              x: (r.left - wrapRect.left) / wrapW,
              y: (r.top  - wrapRect.top)  / wrapH,
              w: r.width  / wrapW,
              h: r.height / wrapH,
            }));
          if (rects.length) {
            const ann: HighlightAnnotation = {
              id: uuidv4(), file_id: fileId, page, type: 'highlight',
              rects, color: highlightColor, text,
            };
            setNewHighlights(prev => [...prev, ann]);
            onAnnotationCreated(ann);
            sel.removeAllRanges();
            // Clear freehand state
            setHlDrawing(false); hlDrawRef.current = false;
            setHlDrawPoints([]);
            return;
          }
        }
      }
    }

    // Fallback: freehand highlight (for non-text / image areas)
    if (hlDrawRef.current && hlDrawPoints.length >= 2) {
      const ann: DrawAnnotation = {
        id: uuidv4(), file_id: fileId, page, type: 'draw',
        points: hlDrawPoints, color: highlightColor, strokeWidth: 20,
      };
      setNewDrawings(d => [...d, ann]);
      onAnnotationCreated(ann);
    }
    setHlDrawing(false); hlDrawRef.current = false;
    setHlDrawPoints([]);
    sel?.removeAllRanges();
  }, [activeTool, highlightColor, fileId, page, vaultPath, wrapperRef, onAnnotationCreated, annotations, newHighlights, onAnnotationDeleted, hlDrawPoints]);

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    el.addEventListener('mouseup', handleMouseUp);
    return () => el.removeEventListener('mouseup', handleMouseUp);
  }, [wrapperRef, handleMouseUp]);

  // ── Freehand-highlight via wrapper events (for non-text areas) ──────────
  useEffect(() => {
    if (activeTool !== 'highlight') return;
    const el = wrapperRef.current;
    if (!el) return;

    const onDown = (e: MouseEvent) => {
      // If the click target is an actual text span, let text selection happen.
      // The textLayer div covers the full page, so we check for a span inside it.
      const target = e.target as HTMLElement;
      const inTextLayer = target.closest('.textLayer') || target.closest('[class*="textLayer"]');
      const isTextSpan = inTextLayer && target.tagName === 'SPAN';
      if (isTextSpan) return;

      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const pt = {
        x: (e.clientX - rect.left) / (rect.width || 1),
        y: (e.clientY - rect.top) / (rect.height || 1),
      };
      setHlDrawPoints([pt]);
      setHlDrawing(true);
      hlDrawRef.current = true;
    };

    const onMove = (e: MouseEvent) => {
      if (!hlDrawRef.current) return;
      const rect = el.getBoundingClientRect();
      setHlDrawPoints(prev => [...prev, {
        x: (e.clientX - rect.left) / (rect.width || 1),
        y: (e.clientY - rect.top) / (rect.height || 1),
      }]);
    };

    el.addEventListener('mousedown', onDown);
    el.addEventListener('mousemove', onMove);
    return () => {
      el.removeEventListener('mousedown', onDown);
      el.removeEventListener('mousemove', onMove);
    };
  }, [activeTool, wrapperRef]);

  /* ── Double-click to select an existing highlight or freehand draw ──────── */
  const allHighlightsRef = useRef<HighlightAnnotation[]>([]);
  const allDrawingsRef = useRef<DrawAnnotation[]>([]);

  useEffect(() => {
    if (activeTool !== 'none') return;
    const el = wrapperRef.current;
    if (!el) return;

    const onDblClick = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      const relX = (e.clientX - rect.left) / (rect.width || 1);
      const relY = (e.clientY - rect.top) / (rect.height || 1);

      // Check all highlights to see if click falls inside any rect
      for (const hl of allHighlightsRef.current) {
        for (const r of hl.rects) {
          if (relX >= r.x && relX <= r.x + r.w && relY >= r.y && relY <= r.y + r.h) {
            e.stopPropagation();
            e.preventDefault();
            window.getSelection()?.removeAllRanges();
            window.dispatchEvent(new CustomEvent('highlightSelected'));
            setSelectedHighlightId(hl.id);
            setShowHlColorPicker(false);
            setSelectedDrawId(null);
            setShowDrawColorPicker(false);
            return;
          }
        }
      }

      // Check freehand draw annotations (thick strokes = freehand highlights)
      const threshold = 0.025; // normalized distance threshold
      for (const dr of allDrawingsRef.current) {
        if (dr.strokeWidth < 10) continue; // only thick strokes (freehand highlights)
        for (const pt of dr.points) {
          const dx = relX - pt.x;
          const dy = relY - pt.y;
          if (Math.sqrt(dx * dx + dy * dy) < threshold) {
            e.stopPropagation();
            e.preventDefault();
            window.getSelection()?.removeAllRanges();
            window.dispatchEvent(new CustomEvent('highlightSelected'));
            setSelectedDrawId(dr.id);
            setShowDrawColorPicker(false);
            setSelectedHighlightId(null);
            setShowHlColorPicker(false);
            return;
          }
        }
      }
    };

    el.addEventListener('dblclick', onDblClick);
    return () => el.removeEventListener('dblclick', onDblClick);
  }, [wrapperRef, activeTool]);

  /* ══════════════════════════════════════════════════════════════════════════
     STICKY NOTE TOOL
  ══════════════════════════════════════════════════════════════════════════ */
  const handleStickyClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (activeTool !== 'sticky') return;
      const rect = e.currentTarget.getBoundingClientRect();
      setPopover({
        id: null,
        x: (e.clientX - rect.left) / (rect.width  || 1),
        y: (e.clientY - rect.top)  / (rect.height || 1),
        content: '',
      });
    },
    [activeTool],
  );

  const saveSticky = () => {
    if (!popover) return;
    if (popover.id) {
      // Update existing sticky
      const existing = allStickies.find(s => s.id === popover.id);
      if (existing) {
        onAnnotationUpdated({ ...existing, content: popover.content });
      }
      setPopover(null);
      return;
    }
    const ann: StickyAnnotation = {
      id: uuidv4(), file_id: fileId, page, type: 'sticky',
      x: popover.x, y: popover.y, content: popover.content,
    };
    onAnnotationCreated(ann);
    setPopover(null);
  };

  /* ══════════════════════════════════════════════════════════════════════════
     FREEHAND DRAW TOOL
  ══════════════════════════════════════════════════════════════════════════ */
  const getRelPos = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / (rect.width  || 1),
        y: (e.clientY - rect.top)  / (rect.height || 1),
      };
    },
    [],
  );

  const handleDrawDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (activeTool !== 'draw') return;
      e.preventDefault();
      const pt = getRelPos(e);
      setDrawPoints([pt]);
      setDrawing(true);
      drawRef.current = true;
    },
    [activeTool, getRelPos],
  );

  const handleDrawMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!drawRef.current) return;
      const pt = getRelPos(e);
      setDrawPoints(prev => [...prev, pt]);
    },
    [getRelPos],
  );

  const handleDrawUp = useCallback(() => {
    if (!drawRef.current) return;
    drawRef.current = false;
    setDrawing(false);
    setDrawPoints(prev => {
      if (prev.length < 2) return [];
      const ann: DrawAnnotation = {
        id: uuidv4(), file_id: fileId, page, type: 'draw',
        points: prev, color: highlightColor, strokeWidth: 2,
      };
      setNewDrawings(d => [...d, ann]);
      onAnnotationCreated(ann);
      return [];
    });
  }, [fileId, page, vaultPath, highlightColor, onAnnotationCreated]);

  /* ══════════════════════════════════════════════════════════════════════════
     ERASER TOOL
  ══════════════════════════════════════════════════════════════════════════ */
  const handleEraserClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (activeTool !== 'eraser') return;
      const rect = e.currentTarget.getBoundingClientRect();
      const cx = (e.clientX - rect.left) / (rect.width  || 1);
      const cy = (e.clientY - rect.top)  / (rect.height || 1);
      const threshold = 0.03;

      const allAnns = [...annotations, ...newHighlights, ...newDrawings];
      let hit: Annotation | null = null;

      for (const ann of allAnns) {
        if (ann.page !== page) continue;
        if (ann.type === 'highlight') {
          for (const r of ann.rects) {
            if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) {
              hit = ann; break;
            }
          }
        } else if (ann.type === 'sticky') {
          if (Math.abs(cx - ann.x) < threshold && Math.abs(cy - ann.y) < threshold) {
            hit = ann;
          }
        } else if (ann.type === 'draw') {
          for (const pt of ann.points) {
            if (Math.abs(cx - pt.x) < threshold && Math.abs(cy - pt.y) < threshold) {
              hit = ann; break;
            }
          }
        } else if (ann.type === 'image') {
          if (cx >= ann.x && cx <= ann.x + ann.width && cy >= ann.y && cy <= ann.y + ann.height) {
            hit = ann; break;
          }
        }
        if (hit) break;
      }

      if (hit) {
        setNewHighlights(prev => prev.filter(a => a.id !== hit!.id));
        setNewDrawings(prev => prev.filter(a => a.id !== hit!.id));
        onAnnotationDeleted(hit.id);
      }
    },
    [activeTool, annotations, newHighlights, newDrawings, page, onAnnotationDeleted],
  );

  /* ═══════════════════════════════════════════════════════════════════════════
     ANNOTATION DRAGGING (sticky + textbox)
  ═══════════════════════════════════════════════════════════════════════════ */
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!dragAnn.current || !wrapperRef.current) return;
      const rect = wrapperRef.current.getBoundingClientRect();
      const pw = rect.width || 1;
      const ph = rect.height || 1;
      const newX = dragAnn.current.origX + (e.clientX - dragAnn.current.startX) / pw;
      const newY = dragAnn.current.origY + (e.clientY - dragAnn.current.startY) / ph;
      const clampedX = Math.max(0, Math.min(1, newX));
      const clampedY = Math.max(0, Math.min(1, newY));

      const { id, type } = dragAnn.current;
      if (type === 'sticky') {
        const ann = allStickies.find(s => s.id === id);
        if (ann) onAnnotationUpdated({ ...ann, x: clampedX, y: clampedY });
      } else if (type === 'textbox') {
        const ann = allTextboxes.find(t => t.id === id);
        if (ann) onAnnotationUpdated({ ...ann, x: clampedX, y: clampedY });
      } else if (type === 'image') {
        const ann = allImagesRef.current.find(i => i.id === id);
        if (ann) {
          // Don't track page transitions during drag — let the image
          // slide off the visible page naturally. On mouseup we'll
          // check bounds and move the image to the correct page.
          onAnnotationUpdated({
            ...ann,
            x: clampedX,
            y: newY,  // unclamped so image slides off-page
          });
        }
      }
    };

    const handleMouseUp = () => {
      const d = dragAnn.current;
      if (d?.type === 'image') {
        const ann = allImagesRef.current.find(i => i.id === d.id);
        if (ann) {
          let targetPage = ann.page;
          let targetY = ann.y;

          if (ann.y + ann.height <= 0 && ann.page > 1) {
            // Entirely above the page → previous page, bottom edge
            targetPage--;
            targetY = Math.max(0, 1 - ann.height);
          } else if (ann.y >= 1) {
            // Entirely below the page → next page, top edge
            targetPage++;
            targetY = 0;
          }

          if (targetPage !== ann.page || targetY !== ann.y) {
            onAnnotationUpdated({
              ...ann,
              x: ann.x,
              y: targetY,
              page: targetPage,
            });
          }
        }
      }
      dragAnn.current = null;
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [wrapperRef, onAnnotationUpdated, annotations]);

  /* ── Image resize drag ────────────────────────────────────────────────── */
  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (!resizeRef.current || !wrapperRef.current) return;
      const rect = wrapperRef.current.getBoundingClientRect();
      const dx = (e.clientX - resizeRef.current.startX) / (rect.width || 1);
      const dy = (e.clientY - resizeRef.current.startY) / (rect.height || 1);
      const { id, handle, origX, origY, origW, origH } = resizeRef.current;
      const ann = allImagesRef.current.find(i => i.id === id);
      if (!ann) return;

      let newX = origX, newY = origY, newW = origW, newH = origH;
      const aspect = origW / origH;

      // Corner handles: free resize but lock aspect ratio
      if (handle === 'se') {
        newW = Math.max(0.02, origW + dx);
        newH = newW / aspect;
      } else if (handle === 'sw') {
        newW = Math.max(0.02, origW - dx);
        newH = newW / aspect;
        newX = origX + origW - newW;
      } else if (handle === 'ne') {
        newW = Math.max(0.02, origW + dx);
        newH = newW / aspect;
        newY = origY + origH - newH;
      } else if (handle === 'nw') {
        newW = Math.max(0.02, origW - dx);
        newH = newW / aspect;
        newX = origX + origW - newW;
        newY = origY + origH - newH;
      } else if (handle === 'e') {
        newW = Math.max(0.02, origW + dx);
      } else if (handle === 'w') {
        newW = Math.max(0.02, origW - dx);
        newX = origX + origW - newW;
      } else if (handle === 's') {
        newH = Math.max(0.02, origH + dy);
      } else if (handle === 'n') {
        newH = Math.max(0.02, origH - dy);
        newY = origY + origH - newH;
      }

      newX = Math.max(0, Math.min(1 - newW, newX));
      newY = Math.max(0, Math.min(1 - newH, newY));

      onAnnotationUpdated({ ...ann, x: newX, y: newY, width: newW, height: newH });
    };

    const handleMouseUp = () => {
      resizeRef.current = null;
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [wrapperRef, onAnnotationUpdated]);

  /* ═══════════════════════════════════════════════════════════════════════════
     MERGE ANNOTATIONS
  ═══════════════════════════════════════════════════════════════════════════ */
  const allHighlights = [
    ...annotations.filter((a): a is HighlightAnnotation => a.type === 'highlight'),
    ...newHighlights,
  ].filter((a, i, arr) => arr.findIndex(b => b.id === a.id) === i);
  allHighlightsRef.current = allHighlights;

  const allStickies = annotations.filter(
    (a): a is StickyAnnotation => a.type === 'sticky',
  );

  const allDrawings = [
    ...annotations.filter((a): a is DrawAnnotation => a.type === 'draw'),
    ...newDrawings,
  ].filter((a, i, arr) => arr.findIndex(b => b.id === a.id) === i);
  allDrawingsRef.current = allDrawings;

  const allTextboxes = annotations.filter(
    (a): a is TextboxAnnotation => a.type === 'textbox',
  );

  const allImages = annotations.filter(
    (a): a is ImageAnnotation => a.type === 'image',
  );
  const allImagesRef = useRef<ImageAnnotation[]>([]);
  allImagesRef.current = allImages;

  /* ═══════════════════════════════════════════════════════════════════════════
      HELPER: SVG points string
  ═══════════════════════════════════════════════════════════════════════════ */
  const toSvgPoints = (pts: Array<{ x: number; y: number }>) =>
    pts.map(p => `${p.x * cssWidth},${p.y * cssHeight}`).join(' ');

  /* ═══════════════════════════════════════════════════════════════════════════
     TEXTBOX COLOR CHOICES
  ═══════════════════════════════════════════════════════════════════════════ */
  const textboxColors = ['#ffffff', '#ef4444', '#22c55e', '#3b82f6', '#eab308', '#ec4899', '#f97316', '#06b6d4'];

  /* ═══════════════════════════════════════════════════════════════════════════
     RENDER — all elements via Fragment, no container div
  ═══════════════════════════════════════════════════════════════════════════ */
  return (
    <>
      {/* ── Tool interaction layer (sticky / draw / eraser / textbox) ── */}
      {(activeTool === 'sticky' || activeTool === 'draw' || activeTool === 'eraser' || activeTool === 'textbox') && (
        <div
          style={{
            position: 'absolute', top: 0, left: 0,
            width: cssWidth, height: cssHeight,
            pointerEvents: 'all',
            cursor: activeTool === 'eraser' ? 'pointer' : 'crosshair',
            zIndex: 5,
          }}
          onClick={
            activeTool === 'sticky' ? handleStickyClick
            : activeTool === 'eraser' ? handleEraserClick
            : activeTool === 'textbox' ? (() => {
                // Single click: dismiss the active textbox (commit if it has content)
                if (textboxEdit) {
                  if (textboxEdit.content.trim()) {
                    const ann: TextboxAnnotation = {
                      id: uuidv4(), file_id: fileId, page, type: 'textbox',
                      x: textboxEdit.x, y: textboxEdit.y,
                      content: textboxEdit.content, color: textColorRef.current, fontSize: fontSizeRef.current,
                    };
                    onAnnotationCreated(ann);
                  }
                  setTextboxEdit(null);
                }
                // Also dismiss any editing textbox
                if (editingTextboxId) {
                  setEditingTextboxId(null);
                }
              })
            : undefined
          }
          onDoubleClick={
            activeTool === 'textbox' ? ((e: React.MouseEvent<HTMLDivElement>) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setTextboxEdit({
                  x: (e.clientX - rect.left) / (rect.width || 1),
                  y: (e.clientY - rect.top) / (rect.height || 1),
                  content: '',
                });
              })
            : undefined
          }
          onMouseDown={activeTool === 'draw' ? handleDrawDown : undefined}
          onMouseMove={activeTool === 'draw' ? handleDrawMove : undefined}
          onMouseUp={activeTool === 'draw' ? handleDrawUp : undefined}
          onMouseLeave={activeTool === 'draw' ? handleDrawUp : undefined}
        />
      )}


      {/* ── Click-outside overlay for selected highlight ── */}
      {selectedHighlightId && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 19, cursor: 'default',
          }}
          onClick={() => {
            setSelectedHighlightId(null);
            setShowHlColorPicker(false);
          }}
        />
      )}

      {/* ── Highlight rects ── */}
      {allHighlights.map(h => {
        const isSelected = selectedHighlightId === h.id;
        return (
          <React.Fragment key={`hl-group-${h.id}`}>
            {h.rects.map((r, i) => (
              <div
                key={`hl-${h.id}-${i}`}
                style={{
                  position: 'absolute',
                  top: r.y * cssHeight, left: r.x * cssWidth,
                  width: r.w * cssWidth, height: r.h * cssHeight,
                  background: h.color,
                  opacity: isSelected ? 0.55 : 0.4,
                  mixBlendMode: 'multiply',
                  borderRadius: 2,
                  pointerEvents: isSelected ? 'auto' : 'none',
                  zIndex: isSelected ? 20 : 3,
                  cursor: isSelected ? 'default' : 'default',
                  outline: isSelected ? '2px solid rgba(255,255,255,0.7)' : 'none',
                  outlineOffset: 1,
                }}
                onClick={isSelected ? (e) => e.stopPropagation() : undefined}
              />
            ))}

            {/* ── Inline toolbar for selected highlight ── */}
            {isSelected && h.rects.length > 0 && (() => {
              // Position toolbar below the last rect of the highlight
              const lastRect = h.rects[h.rects.length - 1];
              return (
                <div
                  style={{
                    position: 'absolute',
                    top: (lastRect.y + lastRect.h) * cssHeight + 6,
                    left: lastRect.x * cssWidth,
                    display: 'flex', alignItems: 'center', gap: '8px',
                    background: 'rgba(0,0,0,0.85)', borderRadius: '20px',
                    padding: '5px 10px',
                    width: 'fit-content',
                    zIndex: 21,
                    pointerEvents: 'all',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* Color circle (toggles picker) */}
                  <div style={{ position: 'relative' }}>
                    <button
                      type="button"
                      onClick={() => setShowHlColorPicker(prev => !prev)}
                      style={{
                        width: 22, height: 22, borderRadius: '50%',
                        background: h.color,
                        border: '2px solid #666', cursor: 'pointer', padding: 0,
                      }}
                      title="Change color"
                    />
                    {showHlColorPicker && (
                      <div style={{
                        position: 'absolute', bottom: '30px', left: '50%',
                        transform: 'translateX(-50%)',
                        display: 'flex', gap: '4px',
                        background: 'rgba(0,0,0,0.95)', borderRadius: '14px',
                        padding: '5px 8px', boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      }}>
                        {highlightPickerColors.map(c => (
                          <button
                            key={c.value}
                            type="button"
                            onClick={() => {
                              const updated: HighlightAnnotation = { ...h, color: c.value };
                              // Update in local new-highlights state
                              setNewHighlights(prev => {
                                const idx = prev.findIndex(a => a.id === h.id);
                                if (idx < 0) return prev;
                                const next = [...prev];
                                next[idx] = updated;
                                return next;
                              });
                              onAnnotationUpdated(updated);
                              setShowHlColorPicker(false);
                            }}
                            style={{
                              width: 18, height: 18, borderRadius: '50%',
                              background: c.value,
                              border: h.color === c.value ? '2px solid #fff' : '1px solid #555',
                              cursor: 'pointer', padding: 0, flexShrink: 0,
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  {/* Delete icon */}
                  <button
                    type="button"
                    onClick={() => {
                      setNewHighlights(prev => prev.filter(a => a.id !== h.id));
                      onAnnotationDeleted(h.id);
                      setSelectedHighlightId(null);
                      setShowHlColorPicker(false);
                    }}
                    style={{
                      background: 'transparent', border: 'none', cursor: 'pointer', padding: '2px',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                    title="Delete"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#aaa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="3 6 5 6 21 6"/>
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                    </svg>
                  </button>
                </div>
              );
            })()}
          </React.Fragment>
        );
      })}

      {/* ── Draw strokes (SVG) ── */}
      {(allDrawings.length > 0 || drawing || hlDrawing) && (
        <svg
          style={{
            position: 'absolute', top: 0, left: 0,
            width: cssWidth, height: cssHeight,
            pointerEvents: 'none', zIndex: 3, overflow: 'visible',
          }}
        >
          {allDrawings.map(d => (
            <polyline
              key={`dr-${d.id}`}
              points={toSvgPoints(d.points)}
              fill="none"
              stroke={d.color}
              strokeWidth={d.strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={d.strokeWidth >= 10 ? 0.4 : 1}
            />
          ))}
          {drawing && drawPoints.length > 1 && (
            <polyline
              points={toSvgPoints(drawPoints)}
              fill="none"
              stroke={highlightColor}
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray="4 2"
            />
          )}
          {hlDrawing && hlDrawPoints.length > 1 && (
            <polyline
              points={toSvgPoints(hlDrawPoints)}
              fill="none"
              stroke={highlightColor}
              strokeWidth={20}
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity={0.4}
            />
          )}
        </svg>
      )}

      {/* ── Click-outside overlay for selected draw annotation ── */}
      {selectedDrawId && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 19, cursor: 'default',
          }}
          onClick={() => {
            setSelectedDrawId(null);
            setShowDrawColorPicker(false);
          }}
        />
      )}

      {/* ── Selected draw annotation toolbar ── */}
      {selectedDrawId && (() => {
        const dr = allDrawings.find(d => d.id === selectedDrawId);
        if (!dr || dr.points.length === 0) return null;
        // Position toolbar near the middle of the stroke
        const midIdx = Math.floor(dr.points.length / 2);
        const midPt = dr.points[midIdx];
        return (
          <div
            style={{
              position: 'absolute',
              top: midPt.y * cssHeight + 16,
              left: midPt.x * cssWidth,
              display: 'flex', alignItems: 'center', gap: '8px',
              background: 'rgba(0,0,0,0.85)', borderRadius: '20px',
              padding: '5px 10px',
              width: 'fit-content',
              zIndex: 21,
              pointerEvents: 'all',
              boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Color circle (toggles picker) */}
            <div style={{ position: 'relative' }}>
              <button
                type="button"
                onClick={() => setShowDrawColorPicker(prev => !prev)}
                style={{
                  width: 22, height: 22, borderRadius: '50%',
                  background: dr.color,
                  border: '2px solid #666', cursor: 'pointer', padding: 0,
                }}
                title="Change color"
              />
              {showDrawColorPicker && (
                <div style={{
                  position: 'absolute', bottom: '30px', left: '50%',
                  transform: 'translateX(-50%)',
                  display: 'flex', gap: '4px',
                  background: 'rgba(0,0,0,0.95)', borderRadius: '14px',
                  padding: '5px 8px', boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                }}>
                  {highlightPickerColors.map(c => (
                    <button
                      key={c.value}
                      type="button"
                      onClick={() => {
                        const updated: DrawAnnotation = { ...dr, color: c.value };
                        setNewDrawings(prev => {
                          const idx = prev.findIndex(a => a.id === dr.id);
                          if (idx < 0) return prev;
                          const next = [...prev];
                          next[idx] = updated;
                          return next;
                        });
                        onAnnotationUpdated(updated);
                        setShowDrawColorPicker(false);
                      }}
                      style={{
                        width: 18, height: 18, borderRadius: '50%',
                        background: c.value,
                        border: dr.color === c.value ? '2px solid #fff' : '1px solid #555',
                        cursor: 'pointer', padding: 0, flexShrink: 0,
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
            {/* Delete icon */}
            <button
              type="button"
              onClick={() => {
                setNewDrawings(prev => prev.filter(a => a.id !== dr.id));
                onAnnotationDeleted(dr.id);
                setSelectedDrawId(null);
                setShowDrawColorPicker(false);
              }}
              style={{
                background: 'transparent', border: 'none', cursor: 'pointer', padding: '2px',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}
              title="Delete"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#aaa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
              </svg>
            </button>
          </div>
        );
      })()}

      {/* ── Sticky note pins ── */}
      {allStickies.map(s => {
        const isEditing = editingStickyId === s.id;
        return (
          <div
            key={`st-${s.id}`}
            style={{
              position: 'absolute',
              top: s.y * cssHeight - 12, left: s.x * cssWidth - 8,
              pointerEvents: 'all', zIndex: 5,
              display: 'flex', alignItems: 'flex-start', gap: '2px',
              cursor: isEditing ? 'default' : 'grab',
            }}
            onMouseDown={e => {
              if (isEditing) return;
              e.stopPropagation();
              dragAnn.current = { id: s.id, type: 'sticky', startX: e.clientX, startY: e.clientY, origX: s.x, origY: s.y };
            }}
          >
            <button
              type="button"
              style={{
                background: 'transparent', border: 'none',
                cursor: 'pointer', fontSize: '20px', lineHeight: 1,
                padding: 0,
              }}
              onClick={e => {
                e.stopPropagation();
                setEditingStickyId(s.id);
                setPopover({ id: s.id, x: s.x, y: s.y, content: s.content });
              }}
              title="Sticky note"
            >
              📌
            </button>

          </div>
        );
      })}

      {/* ── Sticky popover ── */}
      {popover && (
        <div
          style={{
            position: 'absolute',
            top: popover.y * cssHeight, left: popover.x * cssWidth,
            background: '#fffde7', borderRadius: '8px', padding: '12px',
            minWidth: '200px', boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
            zIndex: 20, pointerEvents: 'all',
          }}
          onClick={e => e.stopPropagation()}
        >
          {/* ✕ on top-right corner of yellow box */}
          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              if (popover.id) onAnnotationDeleted(popover.id);
              setPopover(null);
              setEditingStickyId(null);
            }}
            style={{
              position: 'absolute', top: -8, right: -8,
              background: 'rgba(0,0,0,0.7)', border: 'none', borderRadius: '50%',
              width: '20px', height: '20px', cursor: 'pointer',
              color: '#fff', fontSize: '12px', lineHeight: 1,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: 0, boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
            }}
            title="Delete note"
          >
            ✕
          </button>
          <textarea
            autoFocus value={popover.content}
            onChange={e => setPopover(p => p ? { ...p, content: e.target.value } : p)}
            placeholder="Add a note…" rows={4}
            style={{
              width: '100%', background: 'transparent', border: 'none',
              outline: 'none', resize: 'none', fontFamily: 'inherit',
              fontSize: '13px', color: '#333',
            }}
          />
          <div className="flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => { setPopover(null); setEditingStickyId(null); }}
              className="text-xs text-gray-500 hover:text-gray-700 px-2 py-1">Cancel</button>
            <button type="button" onClick={() => { saveSticky(); setEditingStickyId(null); }}
              className="text-xs bg-yellow-400 text-yellow-900 px-3 py-1 rounded hover:bg-yellow-500">Save</button>
          </div>
        </div>
      )}

      {/* ── Click-outside overlay for editing textbox ── */}
      {editingTextboxId && (
        <div
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            zIndex: 19, cursor: 'default',
          }}
          onClick={() => {
            const tb = allTextboxes.find(t => t.id === editingTextboxId);
            if (tb && editingTextboxContent.trim()) {
              onAnnotationUpdated({ ...tb, content: editingTextboxContent, color: editingTextboxColor, fontSize: editingTextboxFontSize });
            } else if (tb && !editingTextboxContent.trim()) {
              onAnnotationDeleted(editingTextboxId);
            }
            setEditingTextboxId(null);
            setShowEditColorPicker(false);
          }}
        />
      )}

      {/* ── Saved textbox annotations ── */}
      {allTextboxes.map(tb => {
        const isEditing = editingTextboxId === tb.id;
        return (
          <div
            key={`tb-${tb.id}`}
            style={{
              position: 'absolute',
              top: tb.y * cssHeight,
              left: tb.x * cssWidth,
              pointerEvents: 'all',
              zIndex: isEditing ? 20 : 4,
              cursor: isEditing ? 'default' : 'grab',
            }}
            onMouseDown={e => {
              if (isEditing) return;
              e.stopPropagation();
              dragAnn.current = { id: tb.id, type: 'textbox', startX: e.clientX, startY: e.clientY, origX: tb.x, origY: tb.y };
            }}
            onDoubleClick={e => {
              e.stopPropagation();
              setEditingTextboxId(tb.id);
              setEditingTextboxContent(tb.content);
              setEditingTextboxColor(tb.color);
              setEditingTextboxFontSize(tb.fontSize);
              setShowEditColorPicker(false);
            }}
          >
            {isEditing ? (
              <div
                onClick={e => e.stopPropagation()}
                onMouseDown={e => e.stopPropagation()}
                onDoubleClick={e => e.stopPropagation()}
              >
                <textarea
                  autoFocus
                  value={editingTextboxContent}
                  onChange={e => {
                    setEditingTextboxContent(e.target.value);
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      const tbx = allTextboxes.find(t => t.id === editingTextboxId);
                      if (tbx && editingTextboxContent.trim()) {
                        onAnnotationUpdated({ ...tbx, content: editingTextboxContent, color: editingTextboxColor, fontSize: editingTextboxFontSize });
                      }
                      setEditingTextboxId(null);
                      setShowEditColorPicker(false);
                    }
                  }}
                  style={{
                    background: 'transparent',
                    border: `1px solid ${editingTextboxColor}`,
                    borderRadius: '4px',
                    color: editingTextboxColor,
                    fontSize: `${editingTextboxFontSize}px`,
                    fontFamily: 'sans-serif',
                    padding: '4px 8px',
                    outline: 'none',
                    minWidth: '60px',
                    width: `${Math.max(60, Math.max(...editingTextboxContent.split('\n').map(l => l.length)) * editingTextboxFontSize * 0.62 + 28)}px`,
                    height: `${Math.max(1, editingTextboxContent.split('\n').length) * editingTextboxFontSize * 1.4 + 12}px`,
                    lineHeight: '1.4',
                    resize: 'none',
                    overflow: 'hidden',
                  }}
                />
                {/* Compact toolbar: current color circle + delete icon */}
                <div style={{
                  display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px',
                  background: 'rgba(0,0,0,0.85)', borderRadius: '20px', padding: '5px 10px',
                  width: 'fit-content',
                }}>
                  {/* Current color circle */}
                  <div style={{ position: 'relative' }}>
                    <button
                      type="button"
                      onClick={() => setShowEditColorPicker(prev => !prev)}
                      style={{
                        width: 22, height: 22, borderRadius: '50%',
                        background: editingTextboxColor,
                        border: '2px solid #666', cursor: 'pointer', padding: 0,
                      }}
                      title="Change color"
                    />
                    {showEditColorPicker && (
                      <div style={{
                        position: 'absolute', bottom: '30px', left: '50%',
                        transform: 'translateX(-50%)',
                        display: 'flex', gap: '4px',
                        background: 'rgba(0,0,0,0.95)', borderRadius: '14px',
                        padding: '5px 8px', boxShadow: '0 2px 8px rgba(0,0,0,0.5)',
                      }}>
                        {textboxColors.map(c => (
                          <button
                            key={c}
                            type="button"
                            onClick={() => { setEditingTextboxColor(c); setShowEditColorPicker(false); }}
                            style={{
                              width: 18, height: 18, borderRadius: '50%',
                              background: c,
                              border: editingTextboxColor === c ? '2px solid #fff' : '1px solid #555',
                              cursor: 'pointer', padding: 0, flexShrink: 0,
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  {/* Delete icon */}
                  <button
                    type="button"
                    onClick={() => { onAnnotationDeleted(tb.id); setEditingTextboxId(null); setShowEditColorPicker(false); }}
                    style={{
                      background: 'transparent', border: 'none', cursor: 'pointer', padding: '2px',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}
                    title="Delete"
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#aaa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="3 6 5 6 21 6"/>
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                    </svg>
                  </button>
                  {/* Font size controls */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '3px' }}>
                    <button
                      type="button"
                      onClick={() => setEditingTextboxFontSize(prev => Math.max(8, prev - 2))}
                      style={{
                        background: 'transparent', border: '1px solid #555', borderRadius: '4px',
                        color: '#aaa', cursor: 'pointer', padding: '0 4px',
                        fontSize: '14px', lineHeight: '20px', fontWeight: 'bold',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        width: 22, height: 22,
                      }}
                      title="Decrease font size"
                    >
                      −
                    </button>
                    <span style={{
                      color: '#ccc', fontSize: '11px', fontWeight: 500,
                      minWidth: '28px', textAlign: 'center', userSelect: 'none',
                    }}>
                      {editingTextboxFontSize}px
                    </span>
                    <button
                      type="button"
                      onClick={() => setEditingTextboxFontSize(prev => Math.min(72, prev + 2))}
                      style={{
                        background: 'transparent', border: '1px solid #555', borderRadius: '4px',
                        color: '#aaa', cursor: 'pointer', padding: '0 4px',
                        fontSize: '14px', lineHeight: '20px', fontWeight: 'bold',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        width: 22, height: 22,
                      }}
                      title="Increase font size"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div
                style={{
                  color: tb.color,
                  fontSize: `${tb.fontSize * propZoom}px`,
                  fontFamily: 'sans-serif',
                  whiteSpace: 'pre-wrap',
                  lineHeight: 1.3,
                  textShadow: '0 0 2px rgba(0,0,0,0.5)',
                }}
              >
                {tb.content}
              </div>
            )}
          </div>
        );
      })}

      {/* ── Active textbox input (new) ── */}
      {textboxEdit && (
        <div
          style={{
            position: 'absolute',
            top: textboxEdit.y * cssHeight,
            left: textboxEdit.x * cssWidth,
            zIndex: 20,
            pointerEvents: 'all',
          }}
          onClick={e => e.stopPropagation()}
        >
          <textarea
            autoFocus
            value={textboxEdit.content}
            onChange={e => {
              setTextboxEdit(prev => prev ? { ...prev, content: e.target.value } : prev);
            }}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.preventDefault();
                if (textboxEdit.content.trim()) {
                  const ann: TextboxAnnotation = {
                    id: uuidv4(), file_id: fileId, page, type: 'textbox',
                    x: textboxEdit.x, y: textboxEdit.y,
                    content: textboxEdit.content, color: textColorRef.current, fontSize: fontSizeRef.current,
                  };
                  onAnnotationCreated(ann);
                }
                setTextboxEdit(null);
              }
            }}
            onBlur={() => {
              if (textboxEdit.content.trim()) {
                const ann: TextboxAnnotation = {
                  id: uuidv4(), file_id: fileId, page, type: 'textbox',
                  x: textboxEdit.x, y: textboxEdit.y,
                  content: textboxEdit.content, color: textColorRef.current, fontSize: fontSizeRef.current,
                };
                onAnnotationCreated(ann);
                setTextboxEdit(null);
              } else {
                setTextboxEdit(null);
              }
            }}
            placeholder="Type here…"
            style={{
              background: 'white',
              border: `1px solid ${propTextColor}`,
              borderRadius: '4px',
              color: propTextColor,
              fontSize: `${propFontSize}px`,
              fontFamily: 'sans-serif',
              padding: '4px 8px',
              outline: 'none',
              minWidth: '60px',
              width: `${Math.max(60, Math.max(...(textboxEdit.content || ' ').split('\n').map(l => l.length)) * propFontSize * 0.62 + 28)}px`,
              height: `${Math.max(1, (textboxEdit.content || ' ').split('\n').length) * propFontSize * 1.4 + 12}px`,
              lineHeight: '1.4',
              resize: 'none',
              overflow: 'hidden',
            }}
          />
        </div>
      )}

      {/* ── Image annotations ── */}
      {allImages.map(img => {
        const isSelected = selectedImageId === img.id;
        const handleSize = 8;
        const handleStyle: React.CSSProperties = {
          position: 'absolute',
          width: handleSize,
          height: handleSize,
          background: 'white',
          border: '1px solid #4a9eff',
          borderRadius: 1,
          zIndex: 22,
          cursor: 'pointer',
          pointerEvents: 'all',
        };

        return (
          <div
            key={`img-${img.id}`}
            data-img-id={img.id}
            style={{
              position: 'absolute',
              top: img.y * cssHeight,
              left: img.x * cssWidth,
              width: img.width * cssWidth,
              height: img.height * cssHeight,
              pointerEvents: 'all',
              cursor: isSelected ? 'default' : 'move',
              zIndex: isSelected ? 20 : 4,
              outline: isSelected ? '2px solid #4a9eff' : 'none',
              outlineOffset: 1,
              borderRadius: 1,
            }}
            onMouseDown={e => {
              e.stopPropagation();
              if (!isSelected) setSelectedImageId(img.id);
              dragAnn.current = {
                id: img.id, type: 'image',
                startX: e.clientX, startY: e.clientY,
                origX: img.x, origY: img.y,
                page: img.page,
              };
            }}
            onClick={e => e.stopPropagation()}
          >
            <img
              src={img.dataUrl}
              alt=""
              draggable={false}
              style={{
                width: '100%', height: '100%',
                objectFit: 'fill',
                pointerEvents: 'none',
                userSelect: 'none',
                display: 'block',
              }}
            />

            {/* Resize handles */}
            {isSelected && (
              <>
                {/* Corners */}
                <div style={{ ...handleStyle, top: -handleSize / 2, left: -handleSize / 2, cursor: 'nwse-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'nw', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, top: -handleSize / 2, right: -handleSize / 2, cursor: 'nesw-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'ne', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, bottom: -handleSize / 2, left: -handleSize / 2, cursor: 'nesw-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'sw', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, bottom: -handleSize / 2, right: -handleSize / 2, cursor: 'nwse-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'se', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                {/* Edges */}
                <div style={{ ...handleStyle, top: -handleSize / 2, left: '50%', marginLeft: -handleSize / 2, cursor: 'ns-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'n', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, bottom: -handleSize / 2, left: '50%', marginLeft: -handleSize / 2, cursor: 'ns-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 's', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, left: -handleSize / 2, top: '50%', marginTop: -handleSize / 2, cursor: 'ew-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'w', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />
                <div style={{ ...handleStyle, right: -handleSize / 2, top: '50%', marginTop: -handleSize / 2, cursor: 'ew-resize' }}
                  onMouseDown={e => { e.stopPropagation(); e.preventDefault();
                    resizeRef.current = { id: img.id, handle: 'e', startX: e.clientX, startY: e.clientY, origX: img.x, origY: img.y, origW: img.width, origH: img.height }; }} />

                {/* Delete button */}
                <button
                  type="button"
                  onClick={e => { e.stopPropagation(); onAnnotationDeleted(img.id); setSelectedImageId(null); }}
                  style={{
                    position: 'absolute',
                    top: -10, right: -10,
                    width: 18, height: 18, borderRadius: '50%',
                    background: 'rgba(0,0,0,0.7)', border: 'none',
                    cursor: 'pointer', padding: 0, zIndex: 23,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    color: '#ff6b6b', fontSize: 11, lineHeight: 1,
                    pointerEvents: 'all',
                  }}
                  title="Delete image"
                >
                  ✕
                </button>
              </>
            )}
          </div>
        );
      })}
    </>
  );
};
