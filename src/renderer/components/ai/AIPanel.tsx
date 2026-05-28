import React, { useCallback, useEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";

import type { SearchResult } from "../../../shared/types";
import { buildVaultPrompt } from "../../utils/buildVaultPrompt";

// ── AI service definitions ───────────────────────────────────────────────────

type AIService = {
  id: string;
  label: string;
  url: string;
  partition: string;
  icon: string;
};

const AI_SERVICES: AIService[] = [
  {
    id: "chatgpt",
    label: "ChatGPT",
    url: "https://chatgpt.com",
    partition: "persist:chatgpt",
    icon: "⬡",
  },
  {
    id: "gemini",
    label: "Gemini",
    url: "https://gemini.google.com",
    partition: "persist:gemini",
    icon: "◈",
  },
  {
    id: "claude",
    label: "Claude",
    url: "https://claude.ai",
    partition: "persist:claude",
    icon: "◉",
  },
];

// ── Tab instance ─────────────────────────────────────────────────────────────

type TabInstance = {
  instanceId: string;
  serviceId: string;
};

let _tabCounter = 0;
const nextInstanceId = (serviceId: string): string => `${serviceId}-${_tabCounter++}`;

// ── Props ────────────────────────────────────────────────────────────────────

type AIPanelProps = {
  vaultPath: string | null;
  onSourcesUpdate: (sources: SearchResult[]) => void;
};

// ── Component ────────────────────────────────────────────────────────────────

export const AIPanel: React.FC<AIPanelProps> = ({ vaultPath, onSourcesUpdate }) => {
  const [tabs, setTabs] = useState<TabInstance[]>(() => {
    const saved = localStorage.getItem('ai-last-active-service');
    const serviceId = saved && AI_SERVICES.some((s) => s.id === saved) ? saved : 'chatgpt';
    return [{ instanceId: nextInstanceId(serviceId), serviceId }];
  });
  const [activeTabId, setActiveTabId] = useState<string>(
    () => tabs[0].instanceId,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);
  const [preloadURL, setPreloadURL] = useState<string | null>(null);
  const webviewRefs = useRef<Record<string, Electron.WebviewTag | null>>({});

  const [loading, setLoading] = useState(false);
  const [, setError] = useState<string | null>(null);

  // ── Settings modal ─────────────────────────────────────────────────────────
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [draftSendToAIPrompt, setDraftSendToAIPrompt] = useState('');
  const [draftStudyAssistantPrompt, setDraftStudyAssistantPrompt] = useState('');

  // ── Close picker on outside click ─────────────────────────────────────────

  useEffect(() => {
    if (!pickerOpen) return;
    const handler = (e: MouseEvent): void => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [pickerOpen]);

  // ── Tab management ────────────────────────────────────────────────────────

  const addTab = useCallback((serviceId: string): void => {
    const instanceId = nextInstanceId(serviceId);
    setTabs((prev) => [...prev, { instanceId, serviceId }]);
    setActiveTabId(instanceId);
    setPickerOpen(false);
  }, []);

  const closeTab = useCallback((instanceId: string): void => {
    setTabs((prev) => {
      if (prev.length === 1) return prev;
      const next = prev.filter((t) => t.instanceId !== instanceId);
      setActiveTabId((cur) => {
        if (cur !== instanceId) return cur;
        const idx = prev.findIndex((t) => t.instanceId === instanceId);
        return next[Math.max(0, idx - 1)].instanceId;
      });
      return next;
    });
  }, []);

  // ── Settings: open modal with saved prompts ────────────────────────────────
  const openSettings = useCallback(() => {
    setDraftSendToAIPrompt(localStorage.getItem('ai-prompt-send-to-ai') ?? '');
    setDraftStudyAssistantPrompt(localStorage.getItem('ai-prompt-study-assistant') ?? '');
    setSettingsOpen(true);
  }, []);

  const handleSavePrompts = useCallback((): void => {
    if (draftSendToAIPrompt.trim()) {
      localStorage.setItem('ai-prompt-send-to-ai', draftSendToAIPrompt.trim());
    } else {
      localStorage.removeItem('ai-prompt-send-to-ai');
    }
    if (draftStudyAssistantPrompt.trim()) {
      localStorage.setItem('ai-prompt-study-assistant', draftStudyAssistantPrompt.trim());
    } else {
      localStorage.removeItem('ai-prompt-study-assistant');
    }
    setSettingsOpen(false);
  }, [draftSendToAIPrompt, draftStudyAssistantPrompt]);

  // ── Persist last active AI service ───────────────────────────────────────────
  useEffect(() => {
    const tab = tabs.find((t) => t.instanceId === activeTabId);
    if (tab) {
      localStorage.setItem('ai-last-active-service', tab.serviceId);
    }
  }, [activeTabId, tabs]);

  // Fetch the preload path once on mount
  useEffect(() => {
    window.electronAPI.getAIPreloadPath().then(setPreloadURL);
  }, []);

  // Register webviews once preload is ready or tabs change
  useEffect(() => {
    if (!preloadURL) return;

    const cleanups: (() => void)[] = [];

    for (const tab of tabs) {
      const el = webviewRefs.current[tab.instanceId];
      if (!el) continue;

      const onReady = (): void => {
        try {
          window.electronAPI.registerWebview(
            tab.instanceId,
            (el as unknown as { getWebContentsId: () => number }).getWebContentsId(),
          );
        } catch {
          // webview may not be fully ready
        }
      };

      el.addEventListener("dom-ready", onReady);
      cleanups.push(() => el.removeEventListener("dom-ready", onReady));
    }

    return () => cleanups.forEach((fn) => fn());
  }, [preloadURL, tabs]);

  // ── Listen for sendToAI event from FloatingActionBar ─────────────────────

  useEffect(() => {
    const handler = async (e: Event): Promise<void> => {
      const { text, customPrompt } = (e as CustomEvent<{ text: string; customPrompt?: string }>).detail;
      if (!text.trim() || loading) return;

      setError(null);

      try {
        const savedPrompt = localStorage.getItem('ai-prompt-send-to-ai');
        const instruction = customPrompt?.trim()
          ? customPrompt.trim()
          : (savedPrompt?.trim() || 'Explain the following text clearly and concisely.');

        const prompt = [
          instruction,
          '',
          'TEXT',
          '----',
          text,
        ].join('\n');

        const { success, error: injErr } = await window.electronAPI.vaultInject(
          activeTabId,
          tabs.find((t) => t.instanceId === activeTabId)?.serviceId ?? activeTabId,
          prompt,
        );

        if (!success) {
          setError(injErr ?? "Failed to send to AI");
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Something went wrong";
        setError(message);
      }
    };

    window.addEventListener("sendToAI", handler);
    return () => window.removeEventListener("sendToAI", handler);
  }, [activeTabId, loading]);

  // ── Listen for screenshotToAI event from ScreenshotOverlay ────────────────

  useEffect(() => {
    const handler = async (e: Event): Promise<void> => {
      const { imageBase64 } = (e as CustomEvent<{ imageBase64: string }>).detail;
      if (!imageBase64) return;

      setError(null);

      try {
        const { success, error: injErr } = await window.electronAPI.vaultInjectImage(
          activeTabId,
          tabs.find((t) => t.instanceId === activeTabId)?.serviceId ?? activeTabId,
          imageBase64,
        );

        if (!success) {
          setError(injErr ?? "Failed to send screenshot to AI");
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Something went wrong";
        setError(message);
      }
    };

    window.addEventListener("screenshotToAI", handler);
    return () => window.removeEventListener("screenshotToAI", handler);
  }, [activeTabId]);

  // ── Listen for ai:ask event from AppLayout ─────────────────────────────────

  useEffect(() => {
    const handler = async (e: Event): Promise<void> => {
      const question = (e as CustomEvent<{ question: string }>).detail.question;
      if (!question.trim() || loading || !vaultPath) return;

      setLoading(true);
      setError(null);
      onSourcesUpdate([]);

      try {
        // 1. Retrieve chunks — take only top 2
        const allResults: SearchResult[] = await window.electronAPI.search(
          question,
          vaultPath,
        );
        const results = allResults.slice(0, 2);

        // 2. Build grounded prompt
        const savedStudyPrompt = localStorage.getItem('ai-prompt-study-assistant');
        const prompt = buildVaultPrompt(question, results, savedStudyPrompt ?? undefined);

        // 3. Inject into active webview
        const { success, error: injErr } = await window.electronAPI.vaultInject(
          activeTabId,
          tabs.find((t) => t.instanceId === activeTabId)?.serviceId ?? activeTabId,
          prompt,
        );

        if (!success) {
          setError(injErr ?? "Failed to send to AI");
          return;
        }

        // 4. Notify parent with sources
        onSourcesUpdate(results);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : "Something went wrong";
        setError(message);
      } finally {
        setLoading(false);
      }
    };

    window.addEventListener("ai:ask", handler);
    return () => window.removeEventListener("ai:ask", handler);
  }, [activeTabId, loading, vaultPath, onSourcesUpdate]);

  // NOTE: Popup handling (Google auth, etc.) is managed from the main process
  // via setWindowOpenHandler in spoofing.ts — do NOT intercept new-window here
  // or auth flows will break.

  if (!preloadURL) {
    return (
      <div className="h-full w-full flex items-center justify-center text-xs text-[#5a5a5a]">
        Loading AI panel…
      </div>
    );
  }

  return (
    <div className="h-full w-full flex flex-col">
      {/* ── Tab row ── */}
      <div className="flex shrink-0 border-b border-[#2a2a2a] bg-[#1a1a1a]">
        {/* Scrollable tab strip */}
        <div
          className="flex flex-1 overflow-x-auto min-w-0"
          style={{ scrollbarWidth: "none" }}
        >
          {tabs.map((tab) => {
            const svc = AI_SERVICES.find((s) => s.id === tab.serviceId)!;
            const svcInstances = tabs.filter((t) => t.serviceId === tab.serviceId);
            const svcIdx = svcInstances.findIndex((t) => t.instanceId === tab.instanceId);
            const label = svcInstances.length > 1 ? `${svc.label} ${svcIdx + 1}` : svc.label;
            const isActive = activeTabId === tab.instanceId;
            return (
              <div
                key={tab.instanceId}
                className={`
                  group shrink-0 flex items-stretch whitespace-nowrap
                  ${isActive ? "border-b-2 border-[#4a9eff] bg-[#1e1e1e]" : "border-b-2 border-transparent hover:bg-[#222]"}
                `}
              >
                <button
                  type="button"
                  onClick={() => setActiveTabId(tab.instanceId)}
                  className={`flex items-center gap-1.5 pl-2.5 pr-1 py-1.5 text-xs font-medium transition-colors ${isActive ? "text-[#e0e0e0]" : "text-[#6a6a6a] group-hover:text-[#9a9a9a]"}`}
                >
                  <span>{svc.icon}</span>
                  <span>{label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeTab(tab.instanceId)}
                  aria-label={`Close ${label}`}
                  className={`flex items-center pr-2 pl-0.5 py-1.5 text-xs transition-colors opacity-0 group-hover:opacity-100 ${isActive ? "text-[#6a6a6a] hover:text-[#e0e0e0]" : "text-[#5a5a5a] hover:text-[#aaa]"}`}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        {/* Settings gear */}
        <button
          type="button"
          onClick={openSettings}
          className="shrink-0 px-2 text-[#5a5a5a] hover:text-[#aaa] hover:bg-[#222] text-sm transition-colors flex items-center border-l border-[#2a2a2a]"
          title="AI Prompt Settings"
        >
          <Settings size={14} />
        </button>

        {/* + button — outside scroll container so dropdown isn't clipped */}
        <div ref={pickerRef} className="relative shrink-0 flex items-stretch border-l border-[#2a2a2a]">
          <button
            type="button"
            onClick={() => setPickerOpen((v) => !v)}
            className="px-2.5 text-[#5a5a5a] hover:text-[#aaa] hover:bg-[#222] text-sm transition-colors"
            title="Add tab"
          >
            +
          </button>
          {pickerOpen && (
            <div className="absolute top-full right-0 mt-0.5 z-50 bg-[#252525] border border-[#333] rounded shadow-lg py-1 min-w-[130px]">
              {AI_SERVICES.map((svc) => (
                <button
                  key={svc.id}
                  type="button"
                  onClick={() => addTab(svc.id)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-[#ccc] hover:bg-[#333] transition-colors"
                >
                  <span>{svc.icon}</span>
                  <span>{svc.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Settings modal ── */}
      {settingsOpen && (
        <div className="absolute inset-0 z-[100] flex items-center justify-center bg-black/50">
          <div
            className="bg-[#252525] border border-[#333] rounded-lg shadow-xl p-4 w-[420px] max-h-[80vh] flex flex-col gap-3"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h2 className="text-xs font-semibold text-[#ccc] tracking-wide uppercase">
              AI Prompt Settings
            </h2>

            <label className="text-[10px] text-[#7a7a7a] leading-tight">
              Default prompt for <span className="text-[#999]">Send to AI</span>
            </label>
            <textarea
              value={draftSendToAIPrompt}
              onChange={(e) => setDraftSendToAIPrompt(e.target.value)}
              placeholder="Explain the following text clearly and concisely."
              className="bg-[#1a1a1a] text-[#d4d4d4] text-xs border border-[#3a3a3a] rounded p-2 resize-none min-h-[60px] outline-none placeholder:text-[#5a5a5a] font-mono leading-relaxed"
            />

            <label className="text-[10px] text-[#7a7a7a] leading-tight">
              Default system prompt for <span className="text-[#999]">Study Assistant</span>
            </label>
            <textarea
              value={draftStudyAssistantPrompt}
              onChange={(e) => setDraftStudyAssistantPrompt(e.target.value)}
              placeholder={"You are a study assistant.\n\nAnswer based on the study material provided below.\nIf the material does not contain enough information, make it clear which parts of your answer come from the material and which are from general knowledge."}
              className="bg-[#1a1a1a] text-[#d4d4d4] text-xs border border-[#3a3a3a] rounded p-2 resize-none min-h-[140px] outline-none placeholder:text-[#5a5a5a] font-mono leading-relaxed"
            />

            <div className="flex justify-end gap-2 mt-1">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="px-3 py-1.5 text-xs text-[#8a8a8a] hover:text-[#ccc] rounded hover:bg-[#333] transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSavePrompts}
                className="px-3 py-1.5 text-xs text-white bg-[#4a9eff] rounded hover:bg-[#3a8eef] transition-colors"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Loading indicator ── */}
      {loading && (
        <div className="shrink-0 px-2.5 py-1.5 bg-[#1a1a1a] border-b border-[#2a2a2a] flex items-center gap-2">
          <div className="w-3 h-3 border-2 border-[#3a3a3a] border-t-[#4a9eff] rounded-full animate-spin" />
          <span className="text-[10px] text-[#6a6a6a]">Searching vault…</span>
        </div>
      )}

      {/* ── Webview container ── */}
      <div className="flex-1 relative min-h-0">
        {tabs.map((tab) => {
          const svc = AI_SERVICES.find((s) => s.id === tab.serviceId)!;
          return (
            <webview
              key={tab.instanceId}
              ref={(el) => {
                webviewRefs.current[tab.instanceId] = el as unknown as Electron.WebviewTag | null;
              }}
              src={svc.url}
              partition={svc.partition}
              preload={preloadURL}
              webpreferences="contextIsolation=no"
              allowpopups={"true" as unknown as boolean}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                display: activeTabId === tab.instanceId ? "flex" : "none",
              }}
            />
          );
        })}
      </div>
    </div>
  );
};
