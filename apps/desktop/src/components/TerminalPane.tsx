import { termFontCss, xtermTheme } from "../appearance";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { clipboardRead, clipboardWrite } from "../lib/clipboard";
import { rpc } from "../lib/rpc";
import { appendWritePending } from "../lib/termWritePump";
import { bumpTermFont, getState, reconnectPane, resizeSession, sendBreak, sendInput, setState, useApp } from "../store";
import { StreamHighlighter } from "../termHighlight";
import type { PaneState } from "../types";

function isCopyKey(e: KeyboardEvent) {
  if (e.metaKey && !e.altKey && e.key.toLowerCase() === "c") return true;
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") return true;
  if (e.ctrlKey && e.key === "Insert") return true;
  return false;
}

function isPasteKey(e: KeyboardEvent) {
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "v") return true;
  if (e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === "Insert") return true;
  return false;
}

function ptyPaste(text: string) {
  return text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
}

/** Coalesce PTY frames onto xterm without per-chunk write callbacks.
 * Callback serialization waited for each parse/paint before the next glyph,
 * so remote echo felt laggy and could flicker under bursty SSH output.
 * Bursts flush once per animation frame (Alacritty-like); tiny idle writes stay immediate. */
function createWritePump(term: Terminal): { write: (text: string) => void; cancel: () => void } {
  let pending = "";
  let scheduled = false;
  let raf = 0;
  const flush = () => {
    scheduled = false;
    raf = 0;
    if (!pending) return;
    const chunk = pending;
    pending = "";
    term.write(chunk);
  };
  return {
    write(text: string) {
      if (!text) return;
      // Idle + small: paint immediately (keystroke echo).
      if (!scheduled && !pending && text.length <= 64) {
        term.write(text);
        return;
      }
      pending = appendWritePending(pending, text);
      if (scheduled) return;
      scheduled = true;
      raf = requestAnimationFrame(flush);
    },
    cancel() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      scheduled = false;
      pending = "";
    },
  };
}

export function TerminalPane({ pane, visible = true }: { pane: PaneState; visible?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal>();
  const searchRef = useRef<SearchAddon>();
  const fitRef = useRef<FitAddon>();
  const writePumpRef = useRef<{ write: (text: string) => void; cancel: () => void }>();
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const disconnectedRef = useRef(pane.disconnected);
  disconnectedRef.current = pane.disconnected;
  const termFontSize = useApp((s) => s.termFontSize);
  const termFont = useApp((s) => s.termFont);
  const termFontCustom = useApp((s) => s.termFontCustom);
  const theme = useApp((s) => s.theme);
  const termHighlights = useApp((s) => s.termHighlights);
  const hlRef = useRef(new StreamHighlighter(termHighlights));
  const decRef = useRef(new TextDecoder("utf-8"));
  const focusedPaneId = useApp((s) => s.focusedPaneId);
  const focusedRef = useRef(false);
  focusedRef.current = visible && focusedPaneId === pane.id;
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);

  useEffect(() => {
    if (!host.current || !paneRef.current.session) return;
    const term = new Terminal({
      // Solid cursor (Alacritty default) — blinking forces continuous canvas repaints.
      cursorBlink: false,
      fontFamily: termFontCss(termFont, termFontCustom),
      fontSize: termFontSize,
      theme: xtermTheme(theme),
      scrollback: 10000,
      fastScrollModifier: "alt",
      fastScrollSensitivity: 5,
      scrollSensitivity: 1,
      rightClickSelectsWord: false,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    const writePump = createWritePump(term);
    term.loadAddon(fit);
    term.loadAddon(search);
    // Canvas renderer: WebGL blanks the whole pane when the layout changes
    // (opening packet capture from a live local shell). GPU compositing still helps.
    term.open(host.current);
    const fitSoon = () => {
      requestAnimationFrame(() => {
        try {
          const el = host.current;
          if (!el || el.clientWidth < 8 || el.clientHeight < 8) return;
          const prevCols = term.cols;
          const prevRows = term.rows;
          fit.fit();
          if (term.cols !== prevCols || term.rows !== prevRows) {
            const sid = paneRef.current.session?.id;
            if (sid) void resizeSession(sid, term.cols, term.rows);
          }
          if (focusedRef.current && !paneRef.current.searchOpen && !document.querySelector(".modal-root, .folder-dlg")) {
            term.focus();
          }
        } catch {
          /* ignore */
        }
      });
    };
    fitSoon();
    termRef.current = term;
    searchRef.current = search;
    fitRef.current = fit;
    writePumpRef.current = writePump;
    const onData = term.onData((data) => {
      const p = paneRef.current;
      if (disconnectedRef.current) {
        if (data === "\r") void reconnectPane(p.id);
        return;
      }
      if (p.session) void sendInput(p.session.id, data);
    });
    const copySel = () => {
      const sel = term.getSelection();
      if (sel) void clipboardWrite(sel);
      return Boolean(sel);
    };
    const pasteClip = async () => {
      const p = paneRef.current;
      if (disconnectedRef.current || !p.session) return;
      const text = await clipboardRead();
      if (text) void sendInput(p.session.id, ptyPaste(text));
    };
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      if (isCopyKey(ev)) {
        copySel();
        return false;
      }
      if (isPasteKey(ev)) {
        void pasteClip();
        return false;
      }
      return true;
    });
    const onSel = term.onSelectionChange(() => {
      const sel = term.getSelection();
      if (sel) void clipboardWrite(sel, "selection");
    });
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu({ x: e.clientX, y: e.clientY });
    };
    const onAux = (e: MouseEvent) => {
      if (e.button !== 1) return;
      e.preventDefault();
      void pasteClip();
    };
    term.element?.addEventListener("contextmenu", onContext);
    term.element?.addEventListener("auxclick", onAux);
    const ro = new ResizeObserver(() => fitSoon());
    ro.observe(host.current);
    window.addEventListener("resize", fitSoon);

    const onKey = (e: KeyboardEvent) => {
      if (getState().clabOpen) return;
      const p = paneRef.current;
      if (p.kind === "serial" && p.session && e.ctrlKey && (e.key === "Pause" || e.key === "Break")) {
        e.preventDefault();
        void sendBreak(p.session.id);
        return;
      }
      // Banner / lost xterm focus: Enter still reconnects when this pane is focused and dead.
      if (
        focusedRef.current &&
        disconnectedRef.current &&
        e.key === "Enter" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const target = e.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, .modal-root")) return;
        e.preventDefault();
        void reconnectPane(p.id);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        if (!focusedRef.current) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, .modal-root")) return;
        e.preventDefault();
        setState((s) => ({
          ...s,
          panes: { ...s.panes, [p.id]: { ...s.panes[p.id], searchOpen: !s.panes[p.id].searchOpen } },
        }));
      }
    };
    window.addEventListener("keydown", onKey);
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      bumpTermFont(e.deltaY < 0 ? 1 : -1);
    };
    host.current.addEventListener("wheel", onWheel, { passive: false });
    term.focus();

    return () => {
      writePump.cancel();
      writePumpRef.current = undefined;
      onData.dispose();
      onSel.dispose();
      term.element?.removeEventListener("contextmenu", onContext);
      term.element?.removeEventListener("auxclick", onAux);
      ro.disconnect();
      window.removeEventListener("resize", fitSoon);
      window.removeEventListener("keydown", onKey);
      host.current?.removeEventListener("wheel", onWheel);
      term.dispose();
    };
    // Keep one xterm for the pane lifetime. Session id changes rebind stdout below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.id]);

  // Bind live PTY bytes (and optional hydrate fallback) whenever the daemon session id changes.
  useEffect(() => {
    const sid = pane.session?.id;
    const writePump = writePumpRef.current;
    if (!sid || !writePump) return;
    decRef.current = new TextDecoder("utf-8");
    // Subscribe first: rpc drains the prebuffer synchronously inside onSessionBytes.
    // That covers the first-connect banner race. Skip hydrate only then (duplicate).
    // Remount (tab switch) has an empty xterm and no prebuffer — hydrate history, and
    // queue live bytes that arrive while scrollback RPC is in flight so we do not blank
    // the pane when the session is still noisy.
    let alive = true;
    let subscribed = false;
    let sawPrebuffer = false;
    let waitingHydrate = false;
    let liveQueue = "";
    const paint = (text: string) => {
      if (text) writePump.write(hlRef.current.feed(text));
    };
    const flushLiveQueue = () => {
      waitingHydrate = false;
      if (!liveQueue) return;
      const q = liveQueue;
      liveQueue = "";
      paint(q);
    };
    const unsub = rpc.onSessionBytes(sid, (bytes) => {
      if (!alive || paneRef.current.session?.id !== sid) return;
      const text = decRef.current.decode(bytes, { stream: true });
      if (!text) return;
      if (!subscribed) {
        sawPrebuffer = true;
        paint(text);
        return;
      }
      if (waitingHydrate) {
        liveQueue = appendWritePending(liveQueue, text);
        return;
      }
      paint(text);
    });
    subscribed = true;
    const cleanup = () => {
      alive = false;
      unsub();
    };
    if (sawPrebuffer) return cleanup;
    waitingHydrate = true;
    // xterm keeps ~10k lines; do not pull the full 2 MiB daemon buffer onto the UI thread.
    const HYDRATE_MAX_CHARS = 128_000;
    void rpc
      .call<{ text?: string }>("session.scrollback", {
        id: sid,
        sessionId: sid,
        session_id: sid,
        redacted: false,
        maxChars: HYDRATE_MAX_CHARS,
        max_chars: HYDRATE_MAX_CHARS,
      })
      .then((r) => {
        if (!alive || paneRef.current.session?.id !== sid) return;
        const text = r?.text ?? "";
        if (text) writePump.write(hlRef.current.feed(text.replace(/\n/g, "\r\n")) + hlRef.current.flush());
        flushLiveQueue();
      })
      .catch(() => {
        if (!alive) return;
        flushLiveQueue();
      });
    return cleanup;
  }, [pane.session?.id]);

  useEffect(() => {
    hlRef.current.setSettings(termHighlights);
  }, [termHighlights]);

  useEffect(() => {
    if (!visible) return;
    const term = termRef.current;
    const fit = fitRef.current;
    const el = host.current;
    if (!term || !fit || !el || el.clientWidth < 8 || el.clientHeight < 8) return;
    term.options.fontSize = termFontSize;
    term.options.fontFamily = termFontCss(termFont, termFontCustom);
    term.options.theme = xtermTheme(theme);
    const prevCols = term.cols;
    const prevRows = term.rows;
    try {
      fit.fit();
    } catch {
      /* ignore */
    }
    if (pane.session && (term.cols !== prevCols || term.rows !== prevRows)) {
      void resizeSession(pane.session.id, term.cols, term.rows);
    }
  }, [visible, termFontSize, termFont, termFontCustom, theme, pane.session?.id]);

  useEffect(() => {
    if (!visible || pane.searchOpen) return;
    if (focusedPaneId !== pane.id) return;
    if (document.querySelector(".modal-root, .folder-dlg")) return;
    termRef.current?.focus();
  }, [visible, focusedPaneId, pane.id, pane.searchOpen, pane.session?.id, pane.disconnected]);

  return (
    <>
      {pane.kind === "serial" && pane.session && (
        <div className="serial-bar">
          <span>Serial console</span>
          <button
            type="button"
            className="ghost"
            disabled={pane.disconnected}
            title="Send a 350ms serial break (AOS-CX boot / menu interrupt). Ctrl+Break also works."
            onClick={() => void sendBreak(pane.session!.id)}
          >
            Send Break
          </button>
        </div>
      )}
      {pane.disconnected && (
        <div className="banner">
          <span>{pane.disconnectReason ?? "Disconnected"} — press Enter to reconnect</span>
          <button type="button" className="ghost" onClick={() => void reconnectPane(pane.id)}>
            Reconnect
          </button>
        </div>
      )}
      {pane.searchOpen && (
        <div className="term-search">
          <input
            className="search"
            autoFocus
            placeholder="Find in buffer"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (e.target.value) searchRef.current?.findNext(e.target.value, { incremental: true, regex: false });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const opts = { incremental: false, regex: false, caseSensitive: false };
                if (e.shiftKey) searchRef.current?.findPrevious(query, opts);
                else searchRef.current?.findNext(query, opts);
              }
              if (e.key === "Escape") {
                setState((s) => ({
                  ...s,
                  panes: { ...s.panes, [pane.id]: { ...s.panes[pane.id], searchOpen: false } },
                }));
              }
            }}
          />
          <button
            type="button"
            className="ghost"
            title="Previous (Shift+Enter)"
            onClick={() => searchRef.current?.findPrevious(query, { incremental: false, regex: false })}
          >
            ↑
          </button>
          <button
            type="button"
            className="ghost"
            title="Next (Enter)"
            onClick={() => searchRef.current?.findNext(query, { incremental: false, regex: false })}
          >
            ↓
          </button>
          <span className="meta">Ctrl+F · Esc</span>
        </div>
      )}
      <div className="term-host" ref={host} />
      {menu && (
        <div
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            disabled={!termRef.current?.hasSelection()}
            onClick={() => {
              const sel = termRef.current?.getSelection();
              if (sel) void clipboardWrite(sel);
              setMenu(null);
            }}
          >
            Copy
          </button>
          <button
            type="button"
            disabled={pane.disconnected || !pane.session}
            onClick={() => {
              setMenu(null);
              if (!pane.session || pane.disconnected) return;
              void clipboardRead().then((text) => {
                if (text && pane.session) void sendInput(pane.session.id, ptyPaste(text));
              });
            }}
          >
            Paste
          </button>
          <button
            type="button"
            onClick={() => {
              termRef.current?.selectAll();
              setMenu(null);
            }}
          >
            Select all
          </button>
          <button
            type="button"
            onClick={() => {
              setMenu(null);
              setState({ settingsOpen: true });
            }}
          >
            Highlight keywords…
          </button>
        </div>
      )}
    </>
  );
}
