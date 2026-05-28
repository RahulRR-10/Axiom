import { clipboard, nativeImage } from 'electron';
import type { WebContents } from 'electron';

const SELECTORS: Record<string, string[]> = {
    chatgpt: [
        '#prompt-textarea',
        'div.ProseMirror[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea',
        '[contenteditable="true"]',
    ],
    claude: [
        '.ProseMirror',
        '[contenteditable="true"]',
        'textarea',
    ],
    gemini: [
        'rich-textarea .ql-editor',
        'rich-textarea [contenteditable="true"]',
        '.ql-editor[contenteditable="true"]',
        '.text-input-field_textarea-wrapper [contenteditable="true"]',
        '.ql-editor',
        '[contenteditable="true"]',
        'textarea',
    ],
};

// Providers where we use native webContents.insertText() instead of
// execCommand (Quill ignores execCommand and paste is blocked without a gesture)
const NATIVE_INSERT_PROVIDERS = new Set(['gemini', 'chatgpt']);

// For providers whose input doesn't respond to synthetic Enter keys,
// we find and click the send button directly.
const SUBMIT_SELECTORS: Record<string, string[]> = {
    chatgpt: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send"]',
        'form button[type="submit"]',
    ],
    gemini: [
        'button.send-button',
        'button[aria-label="Send message"]',
        'button[mattooltip="Send message"]',
        'button[data-tooltip="Send message"]',
        '.send-button-container button',
    ],
};

export async function injectPrompt(
    webContents: WebContents,
    provider: string,
    prompt: string,
): Promise<{ success: boolean; error?: string }> {
    const selectors = SELECTORS[provider];
    if (!selectors) {
        return { success: false, error: `Unknown provider: ${provider}` };
    }

    const useNativeInsert = NATIVE_INSERT_PROVIDERS.has(provider);
    const escaped = JSON.stringify(prompt);
    const submitSelectors = JSON.stringify(SUBMIT_SELECTORS[provider] ?? []);
    const submitDelay = provider === 'gemini' ? 600 : 300;

    // Step 1: Focus the input element and clear any existing content
    const focusScript = `
    (function () {
      const selectors = ${JSON.stringify(selectors)};
      let el = null;
      let matchedSelector = '';
      for (const s of selectors) {
        el = document.querySelector(s);
        if (el) { matchedSelector = s; break; }
      }
      if (!el) {
        return { ok: false, reason: 'No input found. Tried: ' + selectors.join(', ') };
      }

      el.focus();

      if (el.isContentEditable) {
        // Select all and delete to clear
        document.execCommand('selectAll');
        document.execCommand('delete');
      } else {
        el.value = '';
      }

      return { ok: true, selector: matchedSelector };
    })()
  `;

    try {
        const focusResult = await webContents.executeJavaScript(focusScript);
        console.log(`[vaultInject] provider=${provider} focus=`, JSON.stringify(focusResult));
        if (!focusResult?.ok) {
            return { success: false, error: focusResult?.reason ?? 'Focus failed' };
        }

        // Step 2: Insert text
        if (useNativeInsert) {
            // Use Electron's native insertText — operates at the Chromium IME level,
            // so Quill and other frameworks see real input they can't ignore
            await webContents.insertText(prompt);
        } else {
            // Use execCommand for Claude (works fine there)
            const insertScript = `
            (function () {
              const el = document.activeElement;
              if (el && el.isContentEditable) {
                document.execCommand('insertText', false, ${escaped});
              } else if (el && el.tagName === 'TEXTAREA') {
                const nativeSetter = Object.getOwnPropertyDescriptor(
                  window.HTMLTextAreaElement.prototype, 'value'
                ).set;
                nativeSetter.call(el, ${escaped});
                el.dispatchEvent(new Event('input', { bubbles: true }));
              }
              return { ok: true };
            })()
          `;
            await webContents.executeJavaScript(insertScript);
        }

        // Step 3: Wait, then submit
        await new Promise(r => setTimeout(r, submitDelay));

        const submitScript = `
        (async function () {
          const submitSelectors = ${submitSelectors};
          let submitted = false;

          for (const ss of submitSelectors) {
            const btn = document.querySelector(ss);
            if (btn) {
              btn.removeAttribute('disabled');
              btn.click();
              submitted = true;
              break;
            }
          }

          if (!submitted) {
            const el = document.activeElement;
            if (el) {
              el.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', code: 'Enter', keyCode: 13,
                bubbles: true, cancelable: true, composed: true
              }));
              el.dispatchEvent(new KeyboardEvent('keypress', {
                key: 'Enter', code: 'Enter', keyCode: 13,
                bubbles: true, cancelable: true, composed: true
              }));
              el.dispatchEvent(new KeyboardEvent('keyup', {
                key: 'Enter', code: 'Enter', keyCode: 13,
                bubbles: true, cancelable: true, composed: true
              }));

              // Fire beforeinput with insertParagraph — the native signal
              // contenteditable editors (ProseMirror, Lexical) expect on Enter
              if ((el).isContentEditable) {
                el.dispatchEvent(new InputEvent('beforeinput', {
                  inputType: 'insertParagraph',
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                }));
              }

              // Give React/ProseMirror time to process, then retry submit button
              await new Promise(r => setTimeout(r, 150));
              for (const ss of submitSelectors) {
                const btn = document.querySelector(ss);
                if (btn) {
                  btn.removeAttribute('disabled');
                  btn.click();
                  submitted = true;
                  break;
                }
              }
            }
          }

          return { submitted };
        })()
      `;

        const submitResult = await webContents.executeJavaScript(submitScript);
        console.log(`[vaultInject] provider=${provider} submit=`, JSON.stringify(submitResult));

        return { success: true };
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'executeJavaScript threw';
        console.error(`[vaultInject] provider=${provider} error:`, message);
        return { success: false, error: message };
    }
}

export async function injectImage(
    webContents: WebContents,
    provider: string,
    imageBase64: string,
): Promise<{ success: boolean; error?: string }> {
    const selectors = SELECTORS[provider];
    if (!selectors) {
        return { success: false, error: `Unknown provider: ${provider}` };
    }

    try {
        const focusScript = `
        (function () {
          const selectors = ${JSON.stringify(selectors)};
          let el = null;
          for (const s of selectors) {
            el = document.querySelector(s);
            if (el) break;
          }
          if (!el) {
            return { ok: false, reason: 'No input found. Tried: ' + selectors.join(', ') };
          }
          el.focus();
          el.scrollIntoView?.({ block: 'center' });
          return { ok: true };
        })()
      `;

        const focusResult = await webContents.executeJavaScript(focusScript);
        console.log(`[injectImage] provider=${provider} focus=`, JSON.stringify(focusResult));
        if (!focusResult?.ok) {
            return { success: false, error: focusResult?.reason ?? 'Focus failed' };
        }

        // ── Claude: use file-upload input ──────────────────────────────────
        // ProseMirror ignores synthetic ClipboardEvents (untrusted).
        // Instead we find Claude's hidden file input and programmatically
        // set a File on it, which triggers Claude's own upload handling.
        if (provider === 'claude') {
            const claudeUploadScript = `
            (async function () {
              try {
                const base64 = ${JSON.stringify(imageBase64)};
                const binaryStr = atob(base64);
                const len = binaryStr.length;
                const bytes = new Uint8Array(len);
                for (let i = 0; i < len; i++) {
                  bytes[i] = binaryStr.charCodeAt(i);
                }
                const blob = new Blob([bytes], { type: 'image/png' });
                const file = new File([blob], 'screenshot.png', { type: 'image/png', lastModified: Date.now() });

                // Strategy 1: Find Claude's file input and set files on it
                const fileInput = document.querySelector('input[type="file"]');
                if (fileInput) {
                  const dt = new DataTransfer();
                  dt.items.add(file);
                  fileInput.files = dt.files;
                  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
                  return { ok: true, method: 'fileInput' };
                }

                // Strategy 2: Find the attachment button, click it to create
                // the file input, then set files on the new input
                const attachBtn = document.querySelector(
                  'button[aria-label*="Attach"], button[aria-label*="attach"], ' +
                  'button[aria-label*="file"], button[aria-label*="File"], ' +
                  'button[data-testid*="upload"], button[data-testid*="attach"], ' +
                  '[data-testid="file-upload"]'
                );
                if (attachBtn) {
                  attachBtn.click();
                  await new Promise(r => setTimeout(r, 200));
                  const newInput = document.querySelector('input[type="file"]');
                  if (newInput) {
                    const dt = new DataTransfer();
                    dt.items.add(file);
                    newInput.files = dt.files;
                    newInput.dispatchEvent(new Event('change', { bubbles: true }));
                    return { ok: true, method: 'attachButton' };
                  }
                }

                // Strategy 3: Drop event on the editor
                const editor = document.querySelector('.ProseMirror') ||
                               document.querySelector('[contenteditable="true"]');
                if (editor) {
                  const dt = new DataTransfer();
                  dt.items.add(file);
                  editor.dispatchEvent(new DragEvent('drop', {
                    dataTransfer: dt,
                    bubbles: true,
                    cancelable: true,
                  }));
                  return { ok: true, method: 'drop' };
                }

                return { ok: false, reason: 'No upload mechanism found' };
              } catch (err) {
                return { ok: false, reason: err.message };
              }
            })()
          `;

            const result = await webContents.executeJavaScript(claudeUploadScript);
            console.log(`[injectImage] provider=claude result=`, JSON.stringify(result));

            if (!result?.ok) {
                // Fallback: try native clipboard paste as last resort
                console.log('[injectImage] Claude fallback: trying native clipboard paste');
                const imgBuf = Buffer.from(imageBase64, 'base64');
                const img = nativeImage.createFromBuffer(imgBuf);
                if (!img.isEmpty()) {
                    clipboard.writeImage(img);
                    await new Promise(r => setTimeout(r, 150));
                    webContents.paste();
                    await new Promise(r => setTimeout(r, 500));
                    clipboard.clear();
                    return { success: true };
                }
                return { success: false, error: result?.reason ?? 'All Claude upload strategies failed' };
            }

            return { success: true };
        }

        // ── ChatGPT / Gemini: synthetic ClipboardEvent ────────────────────
        // These editors accept synthetic paste events with DataTransfer files.
        const pasteScript = `
        (function () {
          try {
            const base64 = ${JSON.stringify(imageBase64)};
            const binaryStr = atob(base64);
            const len = binaryStr.length;
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
              bytes[i] = binaryStr.charCodeAt(i);
            }
            const blob = new Blob([bytes], { type: 'image/png' });
            const file = new File([blob], 'screenshot.png', { type: 'image/png' });

            const dt = new DataTransfer();
            dt.items.add(file);

            const el = document.activeElement;
            if (!el) return { ok: false, reason: 'No active element' };

            el.dispatchEvent(new ClipboardEvent('paste', {
              clipboardData: dt,
              bubbles: true,
              cancelable: true,
            }));

            return { ok: true };
          } catch (err) {
            return { ok: false, reason: err.message };
          }
        })()
      `;

        const result = await webContents.executeJavaScript(pasteScript);
        console.log(`[injectImage] provider=${provider} paste=`, JSON.stringify(result));

        if (!result?.ok) {
            return { success: false, error: result?.reason ?? 'Paste failed' };
        }

        return { success: true };
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'executeJavaScript threw';
        console.error(`[injectImage] provider=${provider} error:`, message);
        return { success: false, error: message };
    }
}

