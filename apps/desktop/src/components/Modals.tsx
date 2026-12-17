import { useEffect, useRef, useState } from "react";
import {
  approvalPrimaryText,
  approvalProposedCommand,
  approvalSessionId as approvalSessionIdOf,
  dismissProposal,
} from "../lib/approvals-ui";
import {
  backendBlockedWhenCloudOff,
  cloudOffOptionSuffix,
} from "../lib/cloudGate";
import { approve, sidecarDiscoverMcp, sidecarProbe } from "../lib/sidecar";
import { AdvancedSshSettings, AUTOMATIC_SSH_CRYPTO } from "./AdvancedSshSettings";
import { TermHighlightEditor } from "./TermHighlightEditor";
import {
  DENSITIES,
  FONTS,
  LAYOUTS,
  RADII,
  TERM_FONTS,
  TERM_FONT_SIZE,
  THEMES,
  termFontCss,
} from "../appearance";
import {
  deleteAuth,
  deleteCollection,
  diffCaptures,
  saveCapture,
  importFile,
  closeTab,
  getState,
  newTab,
  openLocal,
  openPcapPane,
  openStagePane,
  openSession,
  checkForUpdates,
  saveSettings,
  saveProviderKey,
  clearProviderKey,
  setAppearance,
  patchAppearance,
  runCollection,
  setState,
  toast,
  splitFocused,
  bumpTermFont,
  bumpUiScale,
  resetAppearance,
  setTermHighlights,
  setTermType,
  startDeviceEditor,
  upsertAuth,
  upsertCollection,
  saveDeviceWithLogin,
  upsertDevice,
  useApp,
  inferenceStatus,
  startQuickConnect,
  connectDevice,
  cancelInFlightConnect,
} from "../store";
import { rpc } from "../lib/rpc";
import {
  addPermitToken,
  coercePermitPolicy,
  coercePermitPolicyList,
  isDangerousPermitVerb,
  removePermitToken,
  type PermitPolicyView,
} from "../lib/permitList";
import {
  VENDORS,
  coerceChatBackend,
  emptyDevice,
  isLoopbackInferenceUrl,
  newId,
  normalizeFolderPath,
  vendorLabel,
  type AuthProfile,
  type ChatBackend,
  type Device,
  type DeviceKind,
  type SessionLogin,
  type SshCryptoSettings,
  type Vendor,
} from "../types";
import { loadUpdateCheckOnStart, persistUpdateCheckOnStart } from "../lib/updatePrefs";
import { applyTargetFromChoice, type AppUpdateStatus, type UpdateCheck } from "../lib/updateSync";

function trap(e: KeyboardEvent) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    return;
  }
  if (e.key !== "Enter") return;
  const el = e.target as HTMLElement | null;
  // Newlines in the ask-user box are fine; Enter must never Approve / submit.
  if (el?.tagName === "TEXTAREA" && el.closest(".modal")) {
    e.stopPropagation();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}

export function Modals() {
  const hostKey = useApp((s) => s.hostKey);
  const approval = useApp((s) => s.approval);
  const paletteOpen = useApp((s) => s.paletteOpen);
  const importOpen = useApp((s) => s.importOpen);
  const settingsOpen = useApp((s) => s.settingsOpen);
  const keysOpen = useApp((s) => s.keysOpen);
  const collectionsOpen = useApp((s) => s.collectionsOpen);
  const captureOpen = useApp((s) => s.captureOpen);
  const authOpen = useApp((s) => s.authOpen);
  const deviceEditor = useApp((s) => s.deviceEditor);
  const connectPrompt = useApp((s) => s.connectPrompt);
  const connectFailed = useApp((s) => s.connectFailed);
  const connectProgress = useApp((s) => s.connectProgress);
  const updatePrompt = useApp((s) => s.updatePrompt);
  return (
    <>
      {hostKey && <HostKeyModal />}
      {connectFailed && <ConnectFailedModal />}
      {connectProgress && !connectPrompt && !hostKey && !connectFailed && <ConnectingModal />}
      {approval && <ApprovalModal key={approval.proposalId} />}
      {paletteOpen && <Palette />}
      {importOpen && <ImportModal />}
      {settingsOpen && <SettingsModal />}
      {keysOpen && <KeysModal />}
      {collectionsOpen && <CollectionsModal />}
      {captureOpen && <CaptureModal />}
      {authOpen && <AuthModal />}
      {deviceEditor && <DeviceModal key={deviceEditor.id} device={deviceEditor} />}
      {connectPrompt && <ConnectModal />}
      {updatePrompt && <UpdateModal snapshot={updatePrompt} />}
      <DockerFirstRunModal />
    </>
  );
}

function DockerFirstRunModal() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    try {
      if (localStorage.getItem("late.dockerPrompt.v1")) return;
    } catch {
      return;
    }
    void inferenceStatus("vllm")
      .then((s) => {
        if (s.dockerAvailable) return;
        setOpen(true);
      })
      .catch(() => {
        /* daemon not up yet */
      });
  }, []);
  function dismiss() {
    try {
      localStorage.setItem("late.dockerPrompt.v1", "1");
    } catch {
      /* ignore */
    }
    setOpen(false);
  }
  const hostKey = useApp((s) => s.hostKey);
  const connectPrompt = useApp((s) => s.connectPrompt);
  const connectFailed = useApp((s) => s.connectFailed);
  const connectProgress = useApp((s) => s.connectProgress);
  const deviceEditor = useApp((s) => s.deviceEditor);
  if (!open || hostKey || connectPrompt || connectFailed || connectProgress || deviceEditor) return null;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const win = /Windows/i.test(ua);
  const mac = /Mac OS X|Macintosh/i.test(ua);
  return (
    <div className="modal-root docker-first-run" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="docker-first-run-title">
        <h2 id="docker-first-run-title">Install Docker to use vLLM on this computer?</h2>
        <p>
          Ollama and llama.cpp are included. Model weights are not — use Pull or Download. vLLM Start
          needs Docker so it can pull an image on first use. You can skip this and still use Late.
        </p>
        {win || mac ? (
          <p className="hint">
            This does not install Docker silently. Open the{" "}
            <a href="https://www.docker.com/products/docker-desktop/" target="_blank" rel="noreferrer">
              Docker Desktop
            </a>{" "}
            download (unsigned Late already disclosed).
          </p>
        ) : (
          <p className="hint">
            Example on Ubuntu / Debian: <code>sudo apt install docker.io</code> then{" "}
            <code>sudo usermod -aG docker $USER</code> and log out. See{" "}
            <a href="https://docs.docker.com/engine/install/" target="_blank" rel="noreferrer">
              Docker Engine install
            </a>
            .
          </p>
        )}
        <div className="actions">
          <button type="button" className="ghost" onClick={dismiss}>
            Skip
          </button>
          {(win || mac) && (
            <a
              className="primary"
              href="https://www.docker.com/products/docker-desktop/"
              target="_blank"
              rel="noreferrer"
              onClick={dismiss}
              style={{ display: "inline-flex", alignItems: "center", textDecoration: "none" }}
            >
              Open Docker Desktop download
            </a>
          )}
          {!(win || mac) && (
            <button type="button" className="primary" onClick={dismiss}>
              I’ll install Docker myself
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function HostKeyModal() {
  const hostKey = useApp((s) => s.hostKey)!;
  const [busy, setBusy] = useState(false);
  async function accept() {
    if (busy) return;
    setBusy(true);
    const retry = hostKey.retry;
    setState({ hostKey: null });
    try {
      await retry();
    } catch (err) {
      toast("error", err instanceof Error ? err.message : String(err));
    }
  }
  function cancel() {
    if (busy) return;
    cancelInFlightConnect();
    setState({ hostKey: null });
  }
  const acceptRef = useRef(accept);
  const cancelRef = useRef(cancel);
  acceptRef.current = accept;
  cancelRef.current = cancel;
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelRef.current();
        return;
      }
      if (e.key !== "Enter") return;
      const el = e.target as HTMLElement | null;
      if (el?.tagName === "BUTTON" && !el.classList.contains("primary")) return;
      e.preventDefault();
      e.stopPropagation();
      void acceptRef.current();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className="modal-root hostkey" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal" role="dialog" aria-modal="true">
        <h2>{hostKey.mismatch ? "Host key mismatch" : "Unknown host key"}</h2>
        <p>
          {hostKey.mismatch
            ? "The presented key does not match the pin. An attacker could be intercepting this connection."
            : "This host has never been seen. Trust it only if the fingerprint matches what you expect."}
        </p>
        <div className="fp">host {hostKey.host}</div>
        {hostKey.pinned && <div className="fp">pinned {hostKey.pinned}</div>}
        <div className="fp">presented {hostKey.presented}</div>
        <div className="actions">
          <button type="button" className="ghost" onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={() => void accept()} disabled={busy}>
            {busy ? "Connecting…" : hostKey.mismatch ? "Replace pin and connect" : "Trust and connect"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ConnectingModal() {
  const progress = useApp((s) => s.connectProgress)!;
  function cancel() {
    cancelInFlightConnect();
    setState({ connectPrompt: null });
  }
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className="modal-root connect-failed" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="connecting-title">
        <h2 id="connecting-title">Connecting…</h2>
        <p>Late is contacting {progress.host}. This stops on its own if the host does not answer.</p>
        <div className="actions">
          <button type="button" className="ghost" onClick={cancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function ConnectFailedModal() {
  const fail = useApp((s) => s.connectFailed)!;
  const [busy, setBusy] = useState(false);
  function ok() {
    if (busy) return;
    setState({ connectFailed: null });
  }
  async function retry() {
    if (busy) return;
    setBusy(true);
    const run = fail.retry;
    setState({ connectFailed: null });
    try {
      await run();
    } catch (err) {
      toast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  const retryBtn = useRef<HTMLButtonElement>(null);
  const okRef = useRef(ok);
  const retryRef = useRef(retry);
  okRef.current = ok;
  retryRef.current = retry;
  useEffect(() => {
    retryBtn.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        okRef.current();
        return;
      }
      if (e.key !== "Enter") return;
      const el = e.target as HTMLElement | null;
      if (el?.tagName === "BUTTON" && el !== retryBtn.current) return;
      e.preventDefault();
      e.stopPropagation();
      void retryRef.current();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className="modal-root connect-failed" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="unable-connect-title">
        <h2 id="unable-connect-title">Unable to Connect</h2>
        <p>
          Late could not open a session to <strong>{fail.host}</strong>
          {fail.reason ? ` (${fail.reason})` : ""}.
        </p>
        <p className="hint">The attempt stopped. Nothing is retrying in the background.</p>
        <div className="actions">
          <button type="button" className="ghost" onClick={ok} disabled={busy}>
            OK
          </button>
          <button ref={retryBtn} type="button" className="primary" onClick={() => void retry()} disabled={busy}>
            {busy ? "Connecting…" : "Retry"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ApprovalModal() {
  const approval = useApp((s) => s.approval)!;
  const sessions = useApp((s) => s.sessions);
  const panes = useApp((s) => s.panes);
  const focusedPaneId = useApp((s) => s.focusedPaneId);
  const linux = Boolean(approval.linuxUnrestricted);
  const detail = approval.detail ?? {};
  const [ack, setAck] = useState(false);
  const [always, setAlways] = useState(false);
  const [answer, setAnswer] = useState("");
  const [wrap, setWrap] = useState(true);
  useEffect(() => {
    window.addEventListener("keydown", trap, true);
    return () => window.removeEventListener("keydown", trap, true);
  }, []);
  const blocked = approval.policyAllowed === false;
  const canAlways = !linux && !blocked && approval.kind !== "ask" && approval.allowAlwaysAllow !== false;
  const primary = approvalPrimaryText({ ...approval, detail });
  const sessionId = approvalSessionIdOf(detail);
  const target = sessions.find((s) => s.id === sessionId);
  const focused = focusedPaneId ? panes[focusedPaneId] : undefined;
  const mismatch = Boolean(sessionId && focused?.session?.id && focused.session.id !== sessionId);
  const proposed = approvalProposedCommand(detail);
  async function decide(allow: boolean) {
    try {
      await approve(approval.proposalId, allow, allow ? { alwaysAllow: always && canAlways, answer } : undefined);
      dismissProposal(approval.proposalId);
      setState({ approval: null });
    } catch (err) {
      toast("error", err instanceof Error ? err.message : String(err));
    }
  }
  return (
    <div className="modal-root approval" onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal" role="dialog" aria-modal="true">
        <h2>{approval.title}</h2>
        {linux && <div className="banner linux">Linux session — no permit list, no always-allow. Every command needs an explicit click.</div>}
        {blocked && (
          <div className="banner">
            Permit list denied: {approval.policyReason || "vendor permit list rejected this command"}
            <div className="hint" style={{ marginTop: 8, textTransform: "none", letterSpacing: 0 }}>
              This will not be sent. Copy the command below into the terminal if you want to apply it yourself. The agent should also print the rest of the ACL for you.
            </div>
          </div>
        )}
        {sessionId && approval.kind !== "ask" && (
          <p className="hint">
            Target: {target?.name ?? sessionId}
            {target ? ` (${target.kind})` : ""}
          </p>
        )}
        {mismatch && (
          <div className="banner">This command targets a different session than the focused terminal.</div>
        )}
        {typeof detail.reason === "string" && detail.reason && (
          <p className="hint">{String(detail.reason)}</p>
        )}
        {detail.intent === "remediate" && (
          <div className="banner">This is a suggested fix. It will change device state if you Approve.</div>
        )}
        {detail.intent === "investigate" && (
          <p className="hint">Read-only gather step so the agent can answer your question. Still requires Approve.</p>
        )}
        {proposed && primary && proposed !== primary && (
          <p className="hint">As proposed: {proposed}</p>
        )}
        <div className="fp-toolbar">
          <label className="check">
            <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} />
            Wrap text
          </label>
        </div>
        <pre className={wrap ? "fp wrap" : "fp nowrap"}>{primary}</pre>
        {approval.kind === "ask" && (
          <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer" />
        )}
        <label className="check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          I reviewed the expanded command / request and want it sent.
        </label>
        {canAlways && (
          <label className="check">
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
            Always allow this expanded command in this chat (permit list still runs).
          </label>
        )}
        <div className="actions">
          <button
            type="button"
            className="ghost"
            onClick={() => void decide(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={!ack || blocked}
            onClick={() => void decide(true)}
          >
            Approve
          </button>
        </div>
      </div>
    </div>
  );
}

function Palette() {
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const devices = useApp((s) => s.inventory.devices);
  const items = [
    { id: "local", label: "Open local PTY", run: () => void openLocal() },
    { id: "pcap", label: "Open packet capture", run: () => openPcapPane() },
    { id: "stage", label: "Open staging (CLI / Ansible drafts)", run: () => openStagePane() },
    { id: "tab", label: "New tab", run: () => newTab() },
    { id: "tab-close", label: "Close tab", run: () => closeTab(getState().activeTabId ?? "") },
    { id: "split-l", label: "Split left", run: () => splitFocused("left") },
    { id: "split-r", label: "Split right", run: () => splitFocused("right") },
    { id: "split-u", label: "Split up", run: () => splitFocused("up") },
    { id: "split-d", label: "Split down", run: () => splitFocused("down") },
    { id: "import", label: "Import inventory", run: () => setState({ importOpen: true }) },
    { id: "updates", label: "Check for updates", run: () => void checkForUpdates({ reason: "manual" }) },
    { id: "settings", label: "Settings", run: () => setState({ settingsOpen: true }) },
    { id: "highlights", label: "Keyword highlights (up / down colors)", run: () => setState({ settingsOpen: true }) },
    { id: "keys", label: "API keys", run: () => setState({ keysOpen: true }) },
    { id: "auth", label: "Auth profiles", run: () => setState({ authOpen: true }) },
    { id: "cap", label: "Captures / diff", run: () => setState({ captureOpen: true }) },
    {
      id: "cap-save",
      label: "Save session capture (focused pane)",
      run: () => {
        const pane = getState().focusedPaneId
          ? getState().panes[getState().focusedPaneId!]
          : undefined;
        const sid = pane?.session?.id;
        if (!sid || pane?.kind === "pcap" || pane?.kind === "empty" || pane?.kind === "stage") {
          toast("error", "focus a terminal session first");
          return;
        }
        const name = pane.session?.name?.trim() || "capture";
        void saveCapture(name, sid);
      },
    },
    { id: "quick", label: "Quick Connect (SSH)", run: () => startQuickConnect() },
    { id: "add-ssh", label: "SSH session (advanced)", run: () => startDeviceEditor(undefined, "ssh") },
    { id: "add-serial", label: "New serial console", run: () => startDeviceEditor(undefined, "serial") },
    { id: "add-api", label: "New API controller", run: () => startDeviceEditor(undefined, "api") },
    { id: "zoom-in", label: "Larger terminal text", run: () => bumpTermFont(1) },
    { id: "zoom-out", label: "Smaller terminal text", run: () => bumpTermFont(-1) },
    { id: "zoom-reset", label: "Reset appearance", run: () => resetAppearance() },
    { id: "theme-midnight", label: "Theme: Midnight", run: () => patchAppearance({ theme: "midnight" }) },
    { id: "theme-paper", label: "Theme: Paper", run: () => patchAppearance({ theme: "paper" }) },
    { id: "theme-contrast", label: "Theme: High contrast", run: () => patchAppearance({ theme: "contrast" }) },
    { id: "theme-nord", label: "Theme: Nord", run: () => patchAppearance({ theme: "nord" }) },
    ...devices.map((d) => ({ id: d.id, label: `Connect ${d.name}`, run: () => connectDevice(d) })),
    ...devices
      .filter((d) => d.kind === "ssh")
      .map((d) => ({ id: `scp-${d.id}`, label: `SCP ${d.name}`, run: () => void openSession(d, "sftp") })),
  ].filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  const shown = items.slice(0, 20);
  const active = shown.length ? Math.min(hi, shown.length - 1) : 0;
  function runItem(item: (typeof shown)[number] | undefined) {
    if (!item) return;
    item.run();
    setState({ paletteOpen: false });
  }
  return (
    <div className="modal-root" onMouseDown={() => setState({ paletteOpen: false })}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          placeholder="Command palette"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setHi(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setState({ paletteOpen: false });
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setHi((n) => Math.min(shown.length - 1, n + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setHi((n) => Math.max(0, n - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              runItem(shown[active]);
            }
          }}
        />
        {shown.map((i, idx) => (
          <button
            key={i.id}
            className={`item${idx === active ? " active" : ""}`}
            onMouseEnter={() => setHi(idx)}
            onClick={() => runItem(i)}
          >
            {i.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function ImportModal() {
  const [path, setPath] = useState("");
  const [kind, setKind] = useState("ssh_config");
  return (
    <div className="modal-root" onMouseDown={() => setState({ importOpen: false })}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Import inventory</h2>
        <p>Pass a filesystem path. Passwords in CSV/XML are ignored — map logins to auth profiles after import.</p>
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="ssh_config">OpenSSH config</option>
            <option value="csv">CSV</option>
            <option value="xml">SecureCRT / MTPuTTY XML</option>
          </select>
        </label>
        <label>
          Path
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/home/you/.ssh/config" />
        </label>
        <div className="actions">
          <button className="ghost" onClick={() => setState({ importOpen: false })}>Close</button>
          <button className="primary" onClick={() => void importFile(path, kind)}>Import</button>
        </div>
      </div>
    </div>
  );
}

async function importKeyFile(name: string, file: File) {
  if (file.size > 8192) {
    toast("error", "key file is too large (max 8 KiB)");
    return;
  }
  const text = (await file.text()).trim();
  if (text.length < 8) {
    toast("error", "key file is empty or too short");
    return;
  }
  await saveProviderKey(name, text);
}

function ProviderKeyRow({ name, label }: { name: string; label: string }) {
  const saved = useApp((s) => Boolean(s.providerStatus[name]));
  const [value, setValue] = useState("");
  return (
    <label>
      {label}
      {saved ? <span className="kind-pill"> saved</span> : null}
      <span className="row">
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? "••••••••  (paste a new key to replace)" : "paste key — never shown again"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <button
          className="primary"
          type="button"
          disabled={value.trim().length < 8}
          onClick={() => {
            void saveProviderKey(name, value).then(() => setValue(""));
          }}
        >
          Save
        </button>
        <label className="ghost" style={{ margin: 0, padding: "8px 12px", cursor: "pointer" }}>
          Import file
          <input
            type="file"
            accept=".txt,.key,.pem,text/plain"
            style={{ display: "none" }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void importKeyFile(name, file);
            }}
          />
        </label>
        {saved && (
          <button className="danger" type="button" onClick={() => void clearProviderKey(name)}>
            Clear
          </button>
        )}
      </span>
    </label>
  );
}

function KeysModal() {
  return (
    <div className="modal-root" onMouseDown={() => setState({ keysOpen: false })}>
      <div className="modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <h2>API keys</h2>
        <p className="hint">
          Paste a key or import a small text file. Keys are written to a 0600 vault on your computer
          (<code>~/.config/late/provider-keys.json</code>), never into chat, never returned to the UI,
          and never visible to the six agent tools. Environment variables still override if set.
        </p>
        <ProviderKeyRow name="cursor" label="Cursor API key" />
        <ProviderKeyRow name="openai" label="OpenAI API key" />
        <ProviderKeyRow name="anthropic" label="Anthropic API key" />
        <ProviderKeyRow name="gemini" label="Gemini API key" />
        <ProviderKeyRow name="azure" label="Azure OpenAI key" />
        <ProviderKeyRow name="groq" label="Groq API key" />
        <ProviderKeyRow name="openrouter" label="OpenRouter API key" />
        <ProviderKeyRow name="custom" label="Custom OpenAI-compatible key" />
        <ProviderKeyRow name="mcp" label="MCP Bearer (Authorization header)" />
        <div className="actions">
          <button className="ghost" onClick={() => setState({ keysOpen: false })}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

type ProbeKind = "vllm" | "ollama" | "llamacpp" | "anthropic" | "gemini" | "azure" | "mcp";
type ProbeState = { busy: boolean; ok?: boolean; message: string };

function InferenceUrlRow(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  kind: ProbeKind;
  check?: ProbeState;
  onCheck: () => void;
}) {
  return (
    <>
      <div className="url-check">
        <label>
          {props.label}
          <input value={props.value} onChange={(e) => props.onChange(e.target.value)} />
        </label>
        <button
          type="button"
          className="ghost"
          disabled={props.check?.busy || !props.value.trim()}
          onClick={props.onCheck}
        >
          {props.check?.busy ? "Checking…" : "Check"}
        </button>
      </div>
      {props.check?.message ? (
        <p className={props.check.ok ? "hint" : "hint warn"}>{props.check.message}</p>
      ) : null}
    </>
  );
}

function productLine(p: AppUpdateStatus): string {
  const local = p.localVersion || "unknown";
  const remote = p.remoteVersion ? `latest GitHub release ${p.remoteVersion}` : "no GitHub release";
  if (p.newer) return `installed ${local} on your computer → ${remote}`;
  return `installed ${local} on your computer · ${remote}`;
}

function UpdateSettingsSection() {
  const settings = useApp((s) => s.settings);
  const [onStart, setOnStart] = useState(() => loadUpdateCheckOnStart());
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState("");
  useEffect(() => {
    void window.lateRuntime?.updateMeta?.().then((m) => {
      if (m?.lateVersion) setVersion(m.lateVersion);
    });
  }, []);
  return (
    <div className="setting-switch">
      <h3 className="hint" style={{ margin: 0 }}>Updates</h3>
      <p className="hint" style={{ margin: 0 }}>
        Late {version || "…"} on your computer. Compares that installed version with the latest GitHub release for Late and Agent Orchestrator.
        Does not need Cloud AI. Sidecar stays on 127.0.0.1. Confirm before any download.
      </p>
      <label className="setting-switch-row">
        <span className="setting-switch-copy">
          <strong>Check when Late starts</strong>
          <span>Optional. Asks only if something newer is on GitHub. Does not install by itself.</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-checked={onStart}
          aria-label="Check for updates when Late starts"
          checked={onStart}
          onChange={(e) => {
            const next = e.target.checked;
            setOnStart(next);
            persistUpdateCheckOnStart(next);
          }}
        />
      </label>
      <div className="url-check">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void checkForUpdates({ reason: "manual" }).finally(() => setBusy(false));
          }}
        >
          {busy ? "Checking…" : "Check for updates"}
        </button>
      </div>
      {settings?.mcp_cwd ? (
        <p className="hint" style={{ margin: 0 }}>
          Orchestrator folder from Settings: <code>{settings.mcp_cwd}</code>
        </p>
      ) : null}
    </div>
  );
}

function UpdateModal({ snapshot }: { snapshot: UpdateCheck }) {
  const [phase, setPhase] = useState<"choose" | "confirm">("choose");
  const [which, setWhich] = useState<"late" | "orchestrator" | "both">("both");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const late = snapshot.late;
  const orch = snapshot.orchestrator;
  const unsigned = snapshot.unsignedNote;

  function close() {
    if (busy) return;
    setState({ updatePrompt: null });
  }

  function ask(next: "late" | "orchestrator" | "both") {
    setWhich(next);
    setPhase("confirm");
    setResult(null);
  }

  async function confirmDownload() {
    if (busy) return;
    const apply = window.lateRuntime?.applyUpdates;
    if (!apply) {
      setResult("Download needs the Late window on your computer.");
      return;
    }
    const targets = applyTargetFromChoice(which, snapshot);
    if (!targets.length) {
      setResult("That copy on your computer is already current. Nothing was downloaded.");
      return;
    }
    setBusy(true);
    try {
      const out = await apply({
        confirmed: true,
        which,
        mcpCwd: getState().settings?.mcp_cwd ?? "",
      });
      const steps = Array.isArray(out.steps) ? out.steps : [];
      const text = out.error || steps.map((s) => s.message).join(" ") || "Done.";
      setResult(text);
      if (out.ok) toast("ok", "Saved on your computer.");
      else toast("error", text);
    } catch (err) {
      setResult(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const names =
    which === "both" ? "Late and Agent Orchestrator" : which === "late" ? "Late" : "Agent Orchestrator";

  return (
    <div className="modal-root update-modal" onMouseDown={close}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="update-title">
        <h2 id="update-title">{phase === "confirm" ? "Download on your computer?" : "Updates"}</h2>
        {phase === "choose" ? (
          <>
            <p>
              Compares the installed version on your computer with the latest GitHub release for Late and Agent Orchestrator.
              Nothing downloads until you confirm. This check does not need Cloud AI.
            </p>
            <div className="update-products">
              <div className={late.newer ? "kind-card active" : "kind-card"}>
                <strong>{late.label}</strong>
                <small>{productLine(late)}</small>
                {late.error ? <small className="hint warn">{late.error}</small> : null}
              </div>
              <div className={orch.newer ? "kind-card active" : "kind-card"}>
                <strong>{orch.label}</strong>
                <small>{productLine(orch)}</small>
                {orch.error ? <small className="hint warn">{orch.error}</small> : null}
              </div>
            </div>
            {!snapshot.anyNewer && !late.error && !orch.error && late.remoteVersion ? (
              <p className="hint">
                Installed Late {late.localVersion || "unknown"} on your computer matches the latest GitHub release ({late.remoteVersion}).
                {orch.remoteVersion
                  ? ` Orchestrator ${orch.localVersion || "unknown"} matches the latest GitHub release (${orch.remoteVersion}).`
                  : ""}
              </p>
            ) : null}
            {snapshot.unsignedNote ? <p className="hint warn">{snapshot.unsignedNote}</p> : null}
            <div className="actions update-actions">
              <button type="button" className="ghost" onClick={close}>
                Not now
              </button>
              <button type="button" className="ghost" onClick={() => ask("late")}>
                Update Late
              </button>
              <button type="button" className="ghost" onClick={() => ask("orchestrator")}>
                Update Orchestrator
              </button>
              <button type="button" className="primary" onClick={() => ask("both")}>
                Update both
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              Download {names} from GitHub onto your computer? Late uses the AppImage / .deb / .rpm / .zip / .exe
              already on the release. Orchestrator uses the portable archive.
            </p>
            {unsigned ? <p className="hint warn">{unsigned} This is on your computer.</p> : null}
            {result ? <p className={/fail|error|blocked|Refusing/i.test(result) ? "hint warn" : "hint"}>{result}</p> : null}
            <div className="actions">
              <button type="button" className="ghost" disabled={busy} onClick={() => (result ? close() : setPhase("choose"))}>
                {result ? "Close" : "Back"}
              </button>
              {!result ? (
                <button type="button" className="primary" disabled={busy} onClick={() => void confirmDownload()}>
                  {busy ? "Downloading…" : "Download"}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function SettingsModal() {
  const settings = useApp((s) => s.settings);
  const uiScale = useApp((s) => s.uiScale);
  const termFontSize = useApp((s) => s.termFontSize);
  const termFont = useApp((s) => s.termFont);
  const termFontCustom = useApp((s) => s.termFontCustom);
  const theme = useApp((s) => s.theme);
  const density = useApp((s) => s.density);
  const radius = useApp((s) => s.radius);
  const uiFont = useApp((s) => s.uiFont);
  const layout = useApp((s) => s.layout);
  const termHighlights = useApp((s) => s.termHighlights);
  const [bind, setBind] = useState(settings?.bind ?? "127.0.0.1:7420");
  const [vllm, setVllm] = useState(settings?.vllm_base_url ?? "http://127.0.0.1:8000/v1");
  const [model, setModel] = useState(settings?.vllm_model ?? "local");
  const [ollama, setOllama] = useState(settings?.ollama_base_url ?? "http://127.0.0.1:11434/v1");
  const [ollamaModel, setOllamaModel] = useState(settings?.ollama_model ?? "");
  const [llamaCpp, setLlamaCpp] = useState(settings?.llama_cpp_base_url ?? "http://127.0.0.1:8080/v1");
  const [llamaCppModel, setLlamaCppModel] = useState(settings?.llama_cpp_model ?? "");
  const [anthropicUrl, setAnthropicUrl] = useState(settings?.anthropic_base_url ?? "https://api.anthropic.com");
  const [anthropicModel, setAnthropicModel] = useState(settings?.anthropic_model ?? "claude-sonnet-4-5");
  const [geminiUrl, setGeminiUrl] = useState(settings?.gemini_base_url ?? "https://generativelanguage.googleapis.com");
  const [geminiModel, setGeminiModel] = useState(settings?.gemini_model ?? "gemini-2.5-flash");
  const [azureUrl, setAzureUrl] = useState(settings?.azure_base_url ?? "");
  const [azureDeployment, setAzureDeployment] = useState(settings?.azure_deployment ?? "");
  const [azureApiVersion, setAzureApiVersion] = useState(settings?.azure_api_version ?? "2024-10-21");
  const [defaultBackend, setDefaultBackend] = useState(() => {
    const next = coerceChatBackend(settings?.default_backend);
    const cloud = Boolean(settings?.cloud_chat_enabled);
    if (
      !cloud &&
      backendBlockedWhenCloudOff(next, false, undefined, {
        baseUrl:
          next === "anthropic"
            ? settings?.anthropic_base_url
            : next === "gemini"
              ? settings?.gemini_base_url
              : next === "azure"
                ? settings?.azure_base_url
                : next === "mcp"
                  ? settings?.mcp_url
                  : next === "ollama"
                    ? settings?.ollama_base_url
                    : next === "llamacpp"
                      ? settings?.llama_cpp_base_url
                      : next === "local"
                        ? settings?.vllm_base_url
                        : "",
        privateHosts: settings?.private_inference_hosts,
        mcpStdio: next === "mcp" && !settings?.mcp_url?.trim(),
      })
    ) {
      return "local" as ChatBackend;
    }
    return next;
  });
  const [insecureTls, setInsecureTls] = useState(Boolean(settings?.api_insecure_tls));
  const [cloudChat, setCloudChat] = useState(Boolean(settings?.cloud_chat_enabled));
  const [privateHosts, setPrivateHosts] = useState(settings?.private_inference_hosts ?? "");
  const [mcpEnabled, setMcpEnabled] = useState(Boolean(settings?.mcp_enabled));
  const [mcpCwd, setMcpCwd] = useState(settings?.mcp_cwd ?? "");
  const [mcpCommand, setMcpCommand] = useState(settings?.mcp_command ?? "");
  const [mcpArgs, setMcpArgs] = useState(settings?.mcp_args ?? "");
  const [mcpUrl, setMcpUrl] = useState(settings?.mcp_url ?? "");
  const [logDir, setLogDir] = useState(settings?.log_dir ?? "");
  const [logByDefault, setLogByDefault] = useState(Boolean(settings?.log_sessions_by_default));
  const [advancedSsh, setAdvancedSsh] = useState(false);
  const [sshCryptoDraft, setSshCryptoDraft] = useState<SshCryptoSettings>();
  const [checks, setChecks] = useState<Partial<Record<ProbeKind, ProbeState>>>({});
  const title = useRef<HTMLHeadingElement>(null);
  const sshCrypto = sshCryptoDraft ?? settings?.ssh_crypto;

  useEffect(() => {
    title.current?.focus();
  }, [advancedSsh]);

  function settingsBaseFor(backend: ChatBackend): string {
    if (backend === "local") return vllm;
    if (backend === "ollama") return ollama;
    if (backend === "llamacpp") return llamaCpp;
    if (backend === "anthropic") return anthropicUrl;
    if (backend === "gemini") return geminiUrl;
    if (backend === "azure") return azureUrl;
    if (backend === "mcp") return mcpUrl;
    return "";
  }

  function settingsBackendBlocked(backend: ChatBackend): boolean {
    return backendBlockedWhenCloudOff(backend, cloudChat, undefined, {
      baseUrl: settingsBaseFor(backend),
      privateHosts,
      mcpStdio: backend === "mcp" && !mcpUrl.trim(),
    });
  }

  async function browseLogDir() {
    const picked = await window.lateRuntime?.pickDirectory?.({
      title: "Session log folder",
      defaultPath: logDir || undefined,
    });
    if (picked) setLogDir(picked);
  }

  async function checkUrl(kind: ProbeKind, base: string) {
    setChecks((c) => ({ ...c, [kind]: { busy: true, message: "Checking…" } }));
    try {
      const r = await sidecarProbe(kind, base);
      setChecks((c) => ({ ...c, [kind]: { busy: false, ok: r.ok, message: r.message } }));
    } catch (err) {
      setChecks((c) => ({
        ...c,
        [kind]: { busy: false, ok: false, message: err instanceof Error ? err.message : String(err) },
      }));
    }
  }

  async function discoverOrchestrator() {
    setChecks((c) => ({ ...c, mcp: { busy: true, message: "Looking for local Orchestrator…" } }));
    try {
      const r = await sidecarDiscoverMcp();
      if (!r.ok || !r.url?.trim()) {
        setChecks((c) => ({ ...c, mcp: { busy: false, ok: false, message: r.message } }));
        return;
      }
      setMcpUrl(r.url);
      setMcpEnabled(true);
      setChecks((c) => ({ ...c, mcp: { busy: false, ok: true, message: r.message } }));
    } catch (err) {
      setChecks((c) => ({
        ...c,
        mcp: { busy: false, ok: false, message: err instanceof Error ? err.message : String(err) },
      }));
    }
  }
  return (
    <div className="modal-root" onMouseDown={() => setState({ settingsOpen: false })}>
      <div
        className="modal wide"
        role="dialog"
        aria-labelledby="settings-title"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape" && advancedSsh) {
            e.stopPropagation();
            setAdvancedSsh(false);
          }
        }}
      >
        <h2 id="settings-title" ref={title} tabIndex={-1}>{advancedSsh ? "Advanced SSH" : "Settings"}</h2>
        {advancedSsh ? (
          <>
            <button type="button" className="ghost" onClick={() => setAdvancedSsh(false)}>Back to Settings</button>
            <AdvancedSshSettings value={sshCrypto ?? AUTOMATIC_SSH_CRYPTO} onChange={setSshCryptoDraft} />
          </>
        ) : (
          <button type="button" className="ghost" onClick={() => setAdvancedSsh(true)}>Advanced SSH</button>
        )}
        <div hidden={advancedSsh}>
        <label>Daemon bind<input value={bind} onChange={(e) => setBind(e.target.value)} /></label>
        <label>
          Default chat backend
          <select
            value={defaultBackend}
            onChange={(e) => {
              const next = coerceChatBackend(e.target.value);
              if (settingsBackendBlocked(next)) return;
              setDefaultBackend(next);
            }}
          >
            {([
              ["local", "vLLM"],
              ["llamacpp", "llama.cpp"],
              ["ollama", "Ollama"],
              ["mcp", "MCP"],
              ["anthropic", "Anthropic Claude"],
              ["gemini", "Gemini"],
              ["azure", "Azure"],
              ["cursor", "Cursor SDK"],
            ] as const).map(([value, label]) => {
              const blocked = settingsBackendBlocked(value);
              return (
                <option key={value} value={value} disabled={blocked}>
                  {label}
                  {cloudOffOptionSuffix(blocked, cloudChat)}
                </option>
              );
            })}
          </select>
        </label>
        <div className={cloudChat ? "setting-switch on" : "setting-switch"}>
          <label className="setting-switch-row">
            <span className="setting-switch-copy">
              <strong>Cloud AI</strong>
              <span>
                Cursor and public internet APIs (api.anthropic.com, Gemini, Azure public, OpenAI, Groq, OpenRouter, Cursor). Off by default.
                A private URL on your network is not Cloud AI — set it below.
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={cloudChat}
              aria-label="Cloud AI"
              checked={cloudChat}
              onChange={(e) => {
                const on = e.target.checked;
                setCloudChat(on);
                if (
                  !on &&
                  backendBlockedWhenCloudOff(defaultBackend, false, undefined, {
                    baseUrl: settingsBaseFor(defaultBackend),
                    privateHosts,
                    mcpStdio: defaultBackend === "mcp" && !mcpUrl.trim(),
                  })
                ) {
                  setDefaultBackend("local");
                }
              }}
            />
          </label>
          <p className="setting-switch-note">
            {cloudChat
              ? "On. Session text may leave your computer. Save to apply."
              : "Off. Cursor and public APIs are blocked. Loopback and private-network URLs still work."}
          </p>
        </div>
        <UpdateSettingsSection />
        <h3 className="hint" style={{ marginTop: 4 }}>Helper server</h3>
        <p className="hint">
          This computer (<code>127.0.0.1</code>) or another machine on your homelab / airgapped LAN.
          That is not Cloud AI. The server must speak OpenAI-compatible HTTP:
          <code> GET /v1/models</code> and <code>POST /v1/chat/completions</code>
          (vLLM, llama.cpp, Ollama, LiteLLM, LocalAI). Custom RPC is not supported — put LiteLLM in
          front if the box only speaks something else. Check talks to the sidecar; Save still required
          for chat. Pull / Start only manage a server on this computer.
          In the Agent pane, <strong>Local</strong> is this computer; <strong>Add server</strong> keeps one extra URL per engine.
        </p>
        <InferenceUrlRow
          label="vLLM base URL"
          value={vllm}
          onChange={setVllm}
          kind="vllm"
          check={checks.vllm}
          onCheck={() => void checkUrl("vllm", vllm)}
        />
        <label>vLLM model<input value={model} onChange={(e) => setModel(e.target.value)} /></label>
        <p className="hint">
          Default <code>http://127.0.0.1:8000/v1</code>. Example on the LAN: <code>http://10.0.0.12:8000/v1</code>.
          NVIDIA, AMD, and Intel GPUs all work if the vLLM you run uses them. Late does not bake a vLLM image into the installer; Start needs Docker so it can pull on first use.
        </p>
        <InferenceUrlRow
          label="llama.cpp base URL"
          value={llamaCpp}
          onChange={setLlamaCpp}
          kind="llamacpp"
          check={checks.llamacpp}
          onCheck={() => void checkUrl("llamacpp", llamaCpp)}
        />
        <label>llama.cpp model (optional)<input value={llamaCppModel} onChange={(e) => setLlamaCppModel(e.target.value)} placeholder="first listed model" /></label>
        <p className="hint">
          llama.cpp is bundled (Vulkan on Linux/Windows, Metal on Mac). Download GGUF from Hugging Face in the Agent pane, then Start. You can still run your own <code>llama-server</code> on <code>127.0.0.1:8080</code>.
          On another machine use <code>--host 0.0.0.0</code>. Gated Hub repos need <code>HF_TOKEN</code> (or <code>HUGGING_FACE_HUB_TOKEN</code>) in the environment.
        </p>
        <InferenceUrlRow
          label="Ollama base URL"
          value={ollama}
          onChange={setOllama}
          kind="ollama"
          check={checks.ollama}
          onCheck={() => void checkUrl("ollama", ollama)}
        />
        <label>Ollama model (optional)<input value={ollamaModel} onChange={(e) => setOllamaModel(e.target.value)} placeholder="first pulled model" /></label>
        <p className="hint">
          Ollama is bundled. Click Start in the Agent pane to run <code>ollama serve</code> on loopback, then Pull. You can still use an Ollama you already started.
          On another machine set <code>OLLAMA_HOST=0.0.0.0</code>. Pull library names or Hugging Face ids from the Agent pane only when the URL is this computer.
        </p>
        <h3 className="hint" style={{ marginTop: 12 }}>Anthropic, Gemini, Azure</h3>
        <p className="hint">
          Same private-network gate. Public hosts need Cloud AI. A proxy or private endpoint on RFC1918 / <code>.internal</code> does not.
          Anthropic speaks <code>POST /v1/messages</code>. Gemini speaks <code>:generateContent</code>. Azure uses deployment chat completions and an <code>api-key</code> header.
        </p>
        <InferenceUrlRow
          label="Anthropic base URL"
          value={anthropicUrl}
          onChange={setAnthropicUrl}
          kind="anthropic"
          check={checks.anthropic}
          onCheck={() => void checkUrl("anthropic", anthropicUrl)}
        />
        <label>Anthropic model<input value={anthropicModel} onChange={(e) => setAnthropicModel(e.target.value)} /></label>
        <InferenceUrlRow
          label="Gemini base URL"
          value={geminiUrl}
          onChange={setGeminiUrl}
          kind="gemini"
          check={checks.gemini}
          onCheck={() => void checkUrl("gemini", geminiUrl)}
        />
        <label>Gemini model<input value={geminiModel} onChange={(e) => setGeminiModel(e.target.value)} /></label>
        <InferenceUrlRow
          label="Azure resource URL"
          value={azureUrl}
          onChange={setAzureUrl}
          kind="azure"
          check={checks.azure}
          onCheck={() => void checkUrl("azure", azureUrl)}
        />
        <label>Azure deployment<input value={azureDeployment} onChange={(e) => setAzureDeployment(e.target.value)} placeholder="deployment name" /></label>
        <label>Azure API version<input value={azureApiVersion} onChange={(e) => setAzureApiVersion(e.target.value)} /></label>
        <p className="hint">
          Azure example: <code>https://YOUR_RESOURCE.openai.azure.com</code> or a private endpoint IP/hostname. Save the Azure key under API keys.
        </p>
        <label>
          Private inference hosts
          <input
            value={privateHosts}
            onChange={(e) => setPrivateHosts(e.target.value)}
            placeholder="llm.airgap.mil, gpu-01.lab"
          />
        </label>
        <p className="hint">
          Extra hostnames if the name is not a private IP or <code>.internal</code> / <code>.local</code> / <code>.lan</code> / <code>.home.arpa</code>.
          Use the Custom OpenAI-compatible key if the remote server expects a Bearer token.
        </p>
        <div className={mcpEnabled ? "setting-switch on" : "setting-switch"}>
          <label className="setting-switch-row">
            <span className="setting-switch-copy">
              <strong>MCP</strong>
              <span>
                Extra tools, or pick <strong>MCP</strong> in the Agent menu like vLLM. Second control is
                This computer (folder below) or an HTTP address — same idea as Local vs Add server.
                Off by default for extra tools on other backends. List/status tools run right away.
                Starts and writes still wait for Approve. Send on the MCP backend is the chat round.
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-checked={mcpEnabled}
              aria-label="MCP"
              checked={mcpEnabled}
              onChange={(e) => setMcpEnabled(e.target.checked)}
            />
          </label>
          <p className="setting-switch-note">
            {mcpEnabled
              ? "On. Folder on this computer, or an address on another box. Save, then Check. Late does not start that program for you, and does not send API keys from Settings into it."
              : "Off. The helper still works with its usual tools."}
          </p>
        </div>
        <div className="url-check">
          <label>
            MCP address (Streamable HTTP)
            <input
              value={mcpUrl}
              onChange={(e) => setMcpUrl(e.target.value)}
              placeholder="http://127.0.0.1:8790/mcp"
            />
          </label>
          <button
            type="button"
            className="ghost"
            disabled={checks.mcp?.busy}
            onClick={() => void checkUrl("mcp", mcpUrl)}
          >
            {checks.mcp?.busy ? "Checking…" : "Check"}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={checks.mcp?.busy}
            onClick={() => void discoverOrchestrator()}
          >
            {checks.mcp?.busy ? "Finding…" : "Find Orchestrator"}
          </button>
        </div>
        <p className="hint">
          Leave blank to use the folder below. If both are set, Late uses the address. That program
          must already be listening — Late will not start it. Use Find Orchestrator for advertised local /mcp, or put the <code>/mcp</code> URL printed
          by the GUI or <code>npm run mcp:http</code> here (example{" "}
          <code>http://127.0.0.1:8790/mcp</code> if you left the default port). Same dual-gate as
          chat: your network does not need Cloud AI; a public internet host does.
        </p>
        <label>
          MCP folder (this computer)
          <input
            value={mcpCwd}
            onChange={(e) => setMcpCwd(e.target.value)}
            placeholder="folder on this computer"
          />
        </label>
        {checks.mcp?.message ? (
          <p className={checks.mcp.ok ? "hint" : "hint warn"}>{checks.mcp.message}</p>
        ) : null}
        <label>
          MCP command (optional)
          <input
            value={mcpCommand}
            onChange={(e) => setMcpCommand(e.target.value)}
            placeholder="leave blank for tsx src/index.ts"
          />
        </label>
        <label>
          MCP args (optional)
          <input
            value={mcpArgs}
            onChange={(e) => setMcpArgs(e.target.value)}
            placeholder="only if you set a command"
          />
        </label>
        <p className="hint">
          The folder must stay under your home directory. Blank command uses that folder&apos;s{" "}
          <code>tsx</code> plus <code>src/index.ts</code> (or <code>dist/index.js</code>).
        </p>
        <h3>Session logging</h3>
        <p className="hint">
          Optional SecureCRT-style transcripts on your computer. Files are named{" "}
          <code>name_YYYYMMDD_HHMMSS.log</code> under the folder below (empty = Late data logs).
          The pane <strong>Log</strong> button still starts or stops logging for one session.
        </p>
        <div className="url-check">
          <label>
            Log folder
            <input
              value={logDir}
              onChange={(e) => setLogDir(e.target.value)}
              placeholder="~/.local/share/late/logs"
            />
          </label>
          <button type="button" className="ghost" onClick={() => void browseLogDir()}>
            Browse…
          </button>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={logByDefault}
            onChange={(e) => setLogByDefault(e.target.checked)}
          />
          Start logging when a session connects
        </label>
        <PermitListSection />
        {defaultBackend === "cursor" && (
          <p className="hint">
            Cursor uses the API key stored under API keys. vLLM Start/Download stay in the Agent pane when Local is selected; llama.cpp and Ollama have their own download/pull controls.
          </p>
        )}
        <label className="check">
          <input type="checkbox" checked={insecureTls} onChange={(e) => setInsecureTls(e.target.checked)} />
          Allow invalid TLS certificates on API sessions (lab gear only)
        </label>
        <label>
          UI scale ({Math.round(uiScale * 100)}%)
          <input
            type="range"
            min={0.85}
            max={2}
            step={0.05}
            value={uiScale}
            onChange={(e) => setAppearance(Number(e.target.value), undefined)}
          />
        </label>
        <label>
          Terminal size ({termFontSize}px)
          <input
            type="range"
            min={TERM_FONT_SIZE.min}
            max={TERM_FONT_SIZE.max}
            step={1}
            value={termFontSize}
            onChange={(e) => setAppearance(undefined, Number(e.target.value))}
          />
        </label>
        <label>
          Size (px)
          <input
            type="number"
            min={TERM_FONT_SIZE.min}
            max={TERM_FONT_SIZE.max}
            step={1}
            value={termFontSize}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (!Number.isFinite(n)) return;
              setAppearance(undefined, Math.min(TERM_FONT_SIZE.max, Math.max(TERM_FONT_SIZE.min, Math.round(n))));
            }}
          />
        </label>
        <p className="hint">Ctrl + / − / 0 or Ctrl+mouse wheel also zoom. Default is 115% UI and 18px terminal.</p>
        <div className="appearance-block">
          <h3>Terminal font</h3>
          <p className="hint">Uses fonts already on this computer. Late does not download typefaces.</p>
          <div className="choice-grid">
            {TERM_FONTS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={termFont === f.id ? "choice on" : "choice"}
                style={{ fontFamily: f.id === "custom" ? termFontCss("custom", termFontCustom) : f.css }}
                onClick={() => setTermType({ termFont: f.id })}
              >
                <strong>{f.name}</strong>
                <span>{f.hint}</span>
              </button>
            ))}
          </div>
          {termFont === "custom" && (
            <label>
              Custom font family
              <input
                value={termFontCustom}
                placeholder="Fira Code"
                onChange={(e) => setTermType({ termFontCustom: e.target.value })}
              />
            </label>
          )}
          <pre className="hl-preview" style={{ fontFamily: termFontCss(termFont, termFontCustom), fontSize: termFontSize }}>
            GigabitEthernet1/0/1 is up, line protocol is down
          </pre>
          <h3>Theme</h3>
          <div className="choice-grid">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                className={theme === t.id ? "choice on" : "choice"}
                onClick={() => patchAppearance({ theme: t.id })}
              >
                <span className="choice-swatch">
                  <i style={{ background: t.swatch[0] }} />
                  <i style={{ background: t.swatch[1] }} />
                </span>
                <strong>{t.name}</strong>
                <span>{t.hint}</span>
              </button>
            ))}
          </div>
          <h3>Density</h3>
          <div className="choice-grid">
            {DENSITIES.map((d) => (
              <button
                key={d.id}
                type="button"
                className={density === d.id ? "choice on" : "choice"}
                onClick={() => patchAppearance({ density: d.id })}
              >
                <strong>{d.name}</strong>
                <span>{d.hint}</span>
              </button>
            ))}
          </div>
          <h3>Corners</h3>
          <div className="choice-grid">
            {RADII.map((r) => (
              <button
                key={r.id}
                type="button"
                className={radius === r.id ? "choice on" : "choice"}
                onClick={() => patchAppearance({ radius: r.id })}
              >
                <strong>{r.name}</strong>
              </button>
            ))}
          </div>
          <h3>UI typeface</h3>
          <div className="choice-grid">
            {FONTS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={uiFont === f.id ? "choice on" : "choice"}
                onClick={() => patchAppearance({ font: f.id, uiFont: f.id })}
              >
                <strong>{f.name}</strong>
                <span>{f.hint}</span>
              </button>
            ))}
          </div>
          <h3>Layout</h3>
          <p className="hint">
            Drag the Sessions, Terminal, or Agent titles to rearrange. Drag the dividers between panes to resize.
            Agent → Top puts chat across the full width (drag the bar under it for height). Agent → Wide grows the side column.
            Inside Agent, Hide the models block or drag the bar under it so the transcript gets the room.
          </p>
          <div className="choice-grid">
            {LAYOUTS.map((l) => (
              <button
                key={l.id}
                type="button"
                className={layout === l.id ? "choice on" : "choice"}
                onClick={() => patchAppearance({ layout: l.id })}
              >
                <strong>{l.name}</strong>
                <span>{l.hint}</span>
              </button>
            ))}
          </div>
          <button type="button" className="ghost" onClick={() => resetAppearance()}>
            Reset look
          </button>
        </div>
        <TermHighlightEditor value={termHighlights} onChange={setTermHighlights} />
        <h3 className="hint" style={{ marginTop: 12 }}>API keys (your computer only)</h3>
        <p className="hint">
          Keys are stored in <code>~/.config/late/provider-keys.json</code> mode 0600, separate from SSH passwords.
          The UI is write-only — saved values are never read back. The agent tools cannot fetch them.
          Env vars still override if set.
        </p>
        <ProviderKeyRow name="cursor" label="Cursor API key" />
        <ProviderKeyRow name="openai" label="OpenAI API key" />
        <ProviderKeyRow name="anthropic" label="Anthropic API key" />
        <ProviderKeyRow name="gemini" label="Gemini API key" />
        <ProviderKeyRow name="azure" label="Azure OpenAI key" />
        <ProviderKeyRow name="groq" label="Groq API key" />
        <ProviderKeyRow name="openrouter" label="OpenRouter API key" />
        <ProviderKeyRow name="custom" label="Custom OpenAI-compatible key" />
        <ProviderKeyRow name="mcp" label="MCP Bearer (Authorization header)" />
        </div>
        <div className="actions">
          <button className="ghost" onClick={() => setState({ settingsOpen: false })}>Close</button>
          <button
            className="primary"
            onClick={() =>
              void saveSettings({
                bind,
                vllm_base_url: vllm,
                vllm_model: model,
                vllm_remote_url: isLoopbackInferenceUrl(vllm)
                  ? (settings?.vllm_remote_url ?? "")
                  : vllm.trim(),
                cursor_model: settings?.cursor_model ?? "composer-2.5",
                ollama_base_url: ollama,
                ollama_model: ollamaModel,
                ollama_remote_url: isLoopbackInferenceUrl(ollama)
                  ? (settings?.ollama_remote_url ?? "")
                  : ollama.trim(),
                llama_cpp_base_url: llamaCpp,
                llama_cpp_model: llamaCppModel,
                llama_cpp_remote_url: isLoopbackInferenceUrl(llamaCpp)
                  ? (settings?.llama_cpp_remote_url ?? "")
                  : llamaCpp.trim(),
                anthropic_base_url: anthropicUrl,
                anthropic_model: anthropicModel,
                gemini_base_url: geminiUrl,
                gemini_model: geminiModel,
                azure_base_url: azureUrl,
                azure_deployment: azureDeployment,
                azure_api_version: azureApiVersion,
                default_backend: defaultBackend,
                scrollback_lines: settings?.scrollback_lines ?? 32000,
                turn_timeout_secs: settings?.turn_timeout_secs ?? 90,
                max_agent_rounds: settings?.max_agent_rounds ?? 50,
                pcap_dir: settings?.pcap_dir,
                log_dir: logDir.trim() || settings?.log_dir,
                log_sessions_by_default: logByDefault,
                ssh_crypto: sshCrypto,
                api_insecure_tls: insecureTls,
                cloud_chat_enabled: cloudChat,
                private_inference_hosts: privateHosts,
                mcp_enabled: mcpEnabled,
                mcp_cwd: mcpCwd,
                mcp_command: mcpCommand,
                mcp_args: mcpArgs,
                mcp_url: mcpUrl,
                use_all_gpus: settings?.use_all_gpus !== false,
              })
            }
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}

function PermitListSection() {
  const [vendor, setVendor] = useState<Vendor>("aos_cx");
  const [views, setViews] = useState<PermitPolicyView[]>([]);
  const [allow, setAllow] = useState<string[]>([]);
  const [token, setToken] = useState("");
  const [warn, setWarn] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const current = views.find((v) => v.vendor === vendor) ?? null;
  const linux = vendor === "linux" || Boolean(current?.unrestricted);

  async function load() {
    setErr("");
    try {
      setViews(coercePermitPolicyList(await rpc.call<unknown>("policy.list", {})));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    const row = views.find((v) => v.vendor === vendor);
    setAllow(row ? [...row.allow] : []);
    setToken("");
    setWarn("");
  }, [vendor, views]);

  function add() {
    const next = addPermitToken(allow, token);
    if ("error" in next) {
      setWarn(next.error);
      return;
    }
    setAllow(next.allow);
    setToken("");
    setWarn(
      isDangerousPermitVerb(next.token)
        ? `${next.token} is a dangerous verb (reload / erase / shell). Overlay deny will no longer block it. Approve is still required. Push still needs a click.`
        : "",
    );
  }

  async function save() {
    if (linux) return;
    setBusy(true);
    setErr("");
    try {
      const saved = coercePermitPolicy(await rpc.call<unknown>("policy.set", { vendor, allow }));
      if (saved) {
        setViews((rows) => {
          const rest = rows.filter((r) => r.vendor !== saved.vendor);
          return [...rest, saved];
        });
        setAllow([...saved.allow]);
        toast("ok", `Permit list saved for ${vendorLabel(saved.vendor)}`);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="permit-list">
      <h3>Permit list</h3>
      <p className="hint">
        Commands Late may type on the device after you click <strong>Approve</strong> (on{" "}
        <strong>your computer</strong>). This is not the MCP grant-folder list (folders a helper may write
        after Approve). Linux has no permit list and no always-allow.
      </p>
      <label>
        Vendor
        <select value={vendor} onChange={(e) => setVendor(e.target.value as Vendor)}>
          {VENDORS.map((v) => (
            <option key={v} value={v}>
              {vendorLabel(v)}
            </option>
          ))}
        </select>
      </label>
      {linux ? (
        <p className="hint">
          Linux sessions have no permit list. Every command needs an explicit Approve click.
          Always-allow stays off.
        </p>
      ) : (
        <>
          <p className="hint">
            Allowed verbs
            {current?.path ? (
              <>
                {" "}
                — saved to <code>{current.path}</code>
              </>
            ) : null}
          </p>
          <div className="permit-verbs" aria-label="Allowed verbs">
            {allow.length === 0 ? <span className="hint">None in the overlay file.</span> : null}
            {allow.map((v) => (
              <span key={v} className={isDangerousPermitVerb(v) ? "permit-verb danger" : "permit-verb"}>
                {v}
                <button
                  type="button"
                  className="permit-verb-x"
                  aria-label={`Remove ${v}`}
                  onClick={() => {
                    setAllow(removePermitToken(allow, v));
                    setWarn("");
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          {current && current.builtinAllow.length > 0 ? (
            <>
              <p className="hint">
                Also allowed by Late (built-in floor — removing them from the file does not block them)
              </p>
              <div className="permit-verbs" aria-label="Built-in allowed verbs">
                {current.builtinAllow.map((v) => (
                  <span key={v} className="permit-verb floor">
                    {v}
                  </span>
                ))}
              </div>
            </>
          ) : null}
          <p className="hint">Denied (deny still wins unless you explicitly add the verb above)</p>
          <div className="permit-verbs" aria-label="Denied verbs">
            {(current?.deny ?? []).map((v) => (
              <span key={v} className="permit-verb deny">
                {v}
              </span>
            ))}
            {(current?.denySubstrings ?? []).map((v) => (
              <span key={`sub-${v}`} className="permit-verb deny">
                contains {v}
              </span>
            ))}
          </div>
          <div className="url-check">
            <label>
              Add allow token
              <input
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="name"
                aria-label="Add allow token"
              />
            </label>
            <button type="button" className="ghost" onClick={add}>
              Add
            </button>
          </div>
          {warn ? <p className="hint warn">{warn}</p> : null}
          <div className="actions" style={{ marginTop: 8 }}>
            <button type="button" className="ghost" disabled={busy} onClick={() => void load()}>
              Reload
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save permit list"}
            </button>
          </div>
        </>
      )}
      {err ? <p className="hint warn">{err}</p> : null}
    </div>
  );
}

function CollectionsModal() {
  const collections = useApp((s) => (Array.isArray(s.collections) ? s.collections : []));
  const [name, setName] = useState("lab checks");
  const [cmds, setCmds] = useState("show version\nshow ip route");
  return (
    <div className="modal-root" onMouseDown={() => setState({ collectionsOpen: false })}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Command collections</h2>
        <p className="hint">
          Named playbooks of CLI commands — health checks, show-tech, post-change verify.
          <strong> Run</strong> sends them into the focused SSH, serial, or local terminal, one line at a time.
          The agent never fires these; you do.
        </p>
        {collections.length === 0 && <p className="hint">No collections yet. Save a named command list below.</p>}
        {collections.map((c) => (
          <div key={c.id} className="file">
            {c.name} ({(c.commands ?? []).length})
            <button className="ghost" onClick={() => void runCollection(c.id)}>Run</button>
            <button className="ghost" onClick={() => void deleteCollection(c.id)}>delete</button>
          </div>
        ))}
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Commands<textarea value={cmds} onChange={(e) => setCmds(e.target.value)} /></label>
        <div className="actions">
          <button className="ghost" onClick={() => setState({ collectionsOpen: false })}>Close</button>
          <button
            className="primary"
            onClick={() =>
              void upsertCollection({
                id: newId(),
                name,
                commands: cmds.split("\n").map((s) => s.trim()).filter(Boolean),
              })
            }
          >
            Save collection
          </button>
        </div>
      </div>
    </div>
  );
}

function CaptureModal() {
  const captures = useApp((s) => s.captures);
  const lastDiff = useApp((s) => s.lastDiff);
  const focused = useApp((s) => (s.focusedPaneId ? s.panes[s.focusedPaneId] : undefined));
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [name, setName] = useState(() => focused?.session?.name?.trim() || "capture");
  const sid = focused?.session?.id;
  const canSave =
    !!sid &&
    focused?.kind !== "pcap" &&
    focused?.kind !== "empty" &&
    focused?.kind !== "stage" &&
    focused?.kind !== "sftp";
  return (
    <div className="modal-root" onMouseDown={() => setState({ captureOpen: false })}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Captures</h2>
        <p className="hint">
          List shows names only (bodies stay on disk). Diff loads full text server-side with size caps.
        </p>
        {captures.map((c) => (
          <div key={c.id} className="file">
            {c.name} · {c.command || "—"} · {c.created_at}
          </div>
        ))}
        <label>
          Save name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="capture" />
        </label>
        <label>
          Diff A
          <select value={a} onChange={(e) => setA(e.target.value)}>
            <option value="">select</option>
            {captures.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </label>
        <label>
          Diff B
          <select value={b} onChange={(e) => setB(e.target.value)}>
            <option value="">select</option>
            {captures.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button className="ghost" onClick={() => setState({ captureOpen: false })}>Close</button>
          <button
            className="ghost"
            disabled={!canSave || !name.trim()}
            title={canSave ? `Save scrollback from ${focused?.session?.name ?? "session"}` : "Focus a terminal session first"}
            onClick={() => void saveCapture(name.trim() || "capture", sid!)}
          >
            Save focused
          </button>
          <button className="primary" disabled={!a || !b} onClick={() => void diffCaptures(a, b)}>Diff</button>
        </div>
        {lastDiff && (
          <pre className="fp" style={{ maxHeight: 240, overflow: "auto" }}>
            {lastDiff.map((l) => `${l.tag} ${l.text}`).join("")}
          </pre>
        )}
      </div>
    </div>
  );
}

function AuthModal() {
  const auth = useApp((s) => s.auth);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [keyPath, setKeyPath] = useState("");
  return (
    <div className="modal-root" onMouseDown={() => setState({ authOpen: false })}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Auth profiles</h2>
        <p>Passwords are write-only. The UI never reads them back.</p>
        {auth.map((p) => (
          <div key={p.id} className="file">
            {p.name} · {p.username} {p.has_password ? "· password set" : ""} {p.key_path ? `· ${p.key_path}` : ""}
            <button className="ghost" onClick={() => void deleteAuth(p.id)}>delete</button>
          </div>
        ))}
        <label>Name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>Username<input value={username} onChange={(e) => setUsername(e.target.value)} /></label>
        <label>Password (write-only)<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        <label>Key path<input value={keyPath} onChange={(e) => setKeyPath(e.target.value)} /></label>
        <div className="actions">
          <button className="ghost" onClick={() => setState({ authOpen: false })}>Close</button>
          <button
            className="primary"
            onClick={() => {
              const profile: AuthProfile = {
                id: newId(),
                name,
                username,
                key_path: keyPath || null,
                use_agent: false,
                has_password: Boolean(password),
              };
              void upsertAuth(profile, password || undefined);
            }}
          >
            Save profile
          </button>
        </div>
      </div>
    </div>
  );
}

const SESSION_TYPES: { kind: DeviceKind; title: string; hint: string }[] = [
  { kind: "ssh", title: "SSH", hint: "Router, switch, Linux host — host + port 22" },
  { kind: "serial", title: "Serial", hint: "Console cable — COM / ttyUSB, baud" },
  { kind: "api", title: "API", hint: "Controller REST — base URL only" },
  { kind: "local", title: "Local", hint: "Shell on your computer" },
];

const BAUD_RATES = [9600, 19200, 38400, 57600, 115200];

function matchingSshDevice(host: string, port: number, devices: Device[]): Device | undefined {
  const h = host.trim().toLowerCase();
  if (!h) return undefined;
  const matches = devices.filter(
    (d) => d.kind === "ssh" && !d.jump_host?.trim() && (d.host ?? "").toLowerCase() === h && (d.port ?? 22) === port,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function ConnectModal() {
  const prompt = useApp((s) => s.connectPrompt)!;
  const devices = useApp((s) => s.inventory.devices);
  const auth = useApp((s) => s.auth);
  const saved = prompt.device;
  const [host, setHost] = useState(prompt.host ?? saved?.host ?? "");
  const [port, setPort] = useState(String(prompt.port ?? saved?.port ?? 22));
  const [username, setUsername] = useState(prompt.username ?? "");
  const [password, setPassword] = useState("");
  const [persist, setPersist] = useState<"one-time" | "save">(saved ? "one-time" : "one-time");
  const [savePassword, setSavePassword] = useState(false);
  const [logThisSession, setLogThisSession] = useState(Boolean(saved?.log_session));
  const [busy, setBusy] = useState(false);
  const portNum = Number(port) || 22;
  const match = matchingSshDevice(host, portNum, devices);
  const matchAuth = auth.find((p) => p.id === (match?.auth_profile_id ?? saved?.auth_profile_id ?? ""));
  const hasSavedPassword = prompt.hasSavedPassword || Boolean(matchAuth?.has_password);
  const knownDevice = saved ?? match;

  useEffect(() => {
    if (username || !matchAuth?.username) return;
    setUsername(matchAuth.username);
  }, [matchAuth?.username, username]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancelInFlightConnect();
      setState({ connectPrompt: null });
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  async function connect(e?: { preventDefault(): void }) {
    e?.preventDefault();
    if (busy) return;
    const h = host.trim();
    if (!h) {
      toast("error", "Hostname or IP is required");
      return;
    }
    if (!username.trim()) {
      toast("error", "Username is required");
      return;
    }
    const saveSession = persist === "save";
    const login: SessionLogin = {
      host: h,
      port: portNum,
      username: username.trim(),
      password: password || undefined,
      saveSession,
      savePassword: saveSession && savePassword,
      name: saved?.name || match?.name || h,
      logSession: logThisSession,
    };
    setBusy(true);
    try {
      await openSession(
        knownDevice,
        prompt.kind ?? "ssh",
        prompt.split ? { split: prompt.split } : undefined,
        login,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-root"
      onMouseDown={() => {
        cancelInFlightConnect();
        setState({ connectPrompt: null });
      }}
    >
      <form className="modal" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => void connect(e)}>
        <h2>{saved ? `Connect ${saved.name}` : "Quick Connect"}</h2>
        <p className="hint">
          {saved
            ? "Use the saved login, or type a password for this session only."
            : "Host, port, username, password — then Connect. You do not have to save a session first."}
        </p>
        <div className="row">
          <label>
            Hostname / IP
            <input
              autoFocus={!saved}
              placeholder="10.1.0.12"
              autoComplete="off"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          </label>
          <label>
            Port
            <input
              type="number"
              value={port}
              onChange={(e) => setPort(e.target.value)}
            />
          </label>
        </div>
        <div className="row">
          <label>
            Username
            <input
              autoFocus={Boolean(saved)}
              placeholder="admin"
              autoComplete="off"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </label>
          <label>
            Password
            <input
              type="password"
              autoComplete="off"
              placeholder={hasSavedPassword ? "saved — leave blank to use" : ""}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
        </div>
        {match && !saved && (
          <p className="hint">
            Saved session {match.name} matches this host. Leave the password blank to use the stored login, or type a new one for this time.
          </p>
        )}
        <div className="persist-choice" role="radiogroup" aria-label="Save credentials">
          <label className="check">
            <input
              type="radio"
              name="late-persist"
              checked={persist === "one-time"}
              onChange={() => setPersist("one-time")}
            />
            One-time connection — forget the password when this session closes
          </label>
          <label className="check">
            <input
              type="radio"
              name="late-persist"
              checked={persist === "save"}
              onChange={() => setPersist("save")}
            />
            Save session
          </label>
          {persist === "save" && (
            <label className="check" style={{ marginLeft: 22 }}>
              <input
                type="checkbox"
                checked={savePassword}
                onChange={(e) => setSavePassword(e.target.checked)}
              />
              Save password (0600 secret file on your computer)
            </label>
          )}
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={logThisSession}
            onChange={(e) => setLogThisSession(e.target.checked)}
          />
          Log this session
        </label>
        <div className="actions">
          <button
            type="button"
            className="ghost"
            onClick={() => {
              cancelInFlightConnect();
              setState({ connectPrompt: null });
            }}
          >
            Cancel
          </button>
          {!saved && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                cancelInFlightConnect();
                setState({ connectPrompt: null });
                startDeviceEditor(undefined, "ssh");
              }}
            >
              More options
            </button>
          )}
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </div>
      </form>
    </div>
  );
}

function pick<T>(d: Device, snake: keyof Device, camel: string): T | undefined {
  const rec = d as unknown as Record<string, unknown>;
  return (rec[snake as string] ?? rec[camel]) as T | undefined;
}

function DeviceModal({ device }: { device: Device }) {
  const [d, setD] = useState(device);
  const [ports, setPorts] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const auth = useApp((s) => s.auth);
  const folders = useApp((s) => s.inventory.folders);
  const linked = auth.find((p) => p.id === (device.auth_profile_id ?? ""));
  const [username, setUsername] = useState(linked?.username ?? "");
  const [password, setPassword] = useState("");
  const [keyPath, setKeyPath] = useState(linked?.key_path ?? "");
  const [persist, setPersist] = useState<"one-time" | "save">("save");
  const [savePassword, setSavePassword] = useState(false);

  const connectBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (d.kind !== "serial") return;
    void rpc
      .call<string[]>("serial.list")
      .then((list) => setPorts(Array.isArray(list) ? list : []))
      .catch(() => setPorts(["/dev/ttyUSB0", "/dev/ttyACM0"]));
  }, [d.kind]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setState({ deviceEditor: null });
        return;
      }
      if (e.key !== "Enter" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.tagName === "TEXTAREA" || el?.tagName === "BUTTON" || el?.tagName === "SELECT") return;
      e.preventDefault();
      e.stopPropagation();
      connectBtn.current?.click();
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  function patch(p: Partial<Device>) {
    setD((cur) => ({ ...cur, ...p }));
  }

  function setKind(kind: DeviceKind) {
    const next = emptyDevice(kind);
    setD({
      ...next,
      id: d.id,
      name: d.name,
      folder: d.folder,
      tags: d.tags,
      accent: d.accent,
      vendor: kind === "local" ? "linux" : d.vendor,
      log_session: d.log_session,
    });
  }

  const serialPath = pick<string>(d, "serial_path", "serialPath") ?? d.serial_path ?? "";
  const authId = pick<string>(d, "auth_profile_id", "authProfileId") ?? d.auth_profile_id ?? "";
  const apiUrl = pick<string>(d, "api_base_url", "apiBaseUrl") ?? d.api_base_url ?? "";
  const apiCtl = pick<string>(d, "api_controller", "apiController") ?? d.api_controller ?? "";

  return (
    <div className="modal-root" onMouseDown={() => setState({ deviceEditor: null })}>
      <div className="modal wide" onMouseDown={(e) => e.stopPropagation()}>
        <h2>{device.name ? `Edit ${device.name}` : "New session"}</h2>
        <p className="hint">Pick a session type first — only that type’s settings are shown.</p>
        <div className="kind-grid">
          {SESSION_TYPES.map((t) => (
            <button
              key={t.kind}
              type="button"
              className={`kind-card ${d.kind === t.kind ? "active" : ""}`}
              onClick={() => setKind(t.kind)}
            >
              <strong>{t.title}</strong>
              <small>{t.hint}</small>
            </button>
          ))}
        </div>

        <div className="row">
          <label>
            Session name
            <input
              autoFocus
              placeholder={d.kind === "serial" ? "core-sw1 console" : "core-sw1"}
              value={d.name}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label>
            Folder
            <input
              list="late-folders"
              placeholder="Sites/NYC/Core"
              value={d.folder ?? ""}
              onChange={(e) => patch({ folder: e.target.value || null })}
            />
            <datalist id="late-folders">
              {folders.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          </label>
        </div>
        {d.kind !== "local" && (
          <label>
            Vendor / OS (permit list)
            <select
              value={d.vendor}
              onChange={(e) => patch({ vendor: e.target.value as Device["vendor"] })}
            >
              {VENDORS.map((v) => (
                <option key={v} value={v}>
                  {vendorLabel(v)}
                </option>
              ))}
            </select>
          </label>
        )}

        {d.kind === "ssh" && (
          <>
            <div className="row">
              <label>
                Hostname / IP
                <input
                  placeholder="192.0.2.1 or core-sw1.lab"
                  value={d.host ?? ""}
                  onChange={(e) => patch({ host: e.target.value })}
                />
              </label>
              <label>
                SSH port
                <input
                  type="number"
                  value={d.port ?? 22}
                  onChange={(e) => patch({ port: Number(e.target.value) })}
                />
              </label>
            </div>
            <div className="row">
              <label>
                Username
                <input
                  placeholder="admin"
                  autoComplete="off"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </label>
              <label>
                Password
                <input
                  type="password"
                  autoComplete="new-password"
                  placeholder={
                    auth.find((p) => p.id === authId)?.has_password
                      ? "saved — leave blank to keep"
                      : "saved with this session"
                  }
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
            </div>
            <p className="hint">
              Connect logs in from this dialog. One-time never writes the password. Save session
              stores the host on your computer; Save password uses the 0600 secret file.
            </p>
            <label>
              Private key (optional)
              <input
                placeholder="/home/you/.ssh/id_ed25519"
                value={keyPath}
                onChange={(e) => setKeyPath(e.target.value)}
              />
            </label>
            {auth.length > 0 && (
              <label>
                Or reuse a saved login
                <select
                  value={authId}
                  onChange={(e) => {
                    const id = e.target.value || null;
                    patch({ auth_profile_id: id });
                    const p = auth.find((x) => x.id === id);
                    if (p) {
                      setUsername(p.username);
                      setKeyPath(p.key_path ?? "");
                      setPassword("");
                    }
                  }}
                >
                  <option value="">new login for this session</option>
                  {auth.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.username})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Jump host
              <input
                placeholder="optional bastion"
                value={d.jump_host ?? ""}
                onChange={(e) => patch({ jump_host: e.target.value || null })}
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={d.legacy_ssh}
                onChange={(e) => patch({ legacy_ssh: e.target.checked })}
              />
              Allow older SSH algorithms (legacy gear)
            </label>
          </>
        )}

        {d.kind === "serial" && (
          <>
            <div className="row">
              <label>
                Serial port
                <select
                  value={serialPath}
                  onChange={(e) => patch({ serial_path: e.target.value })}
                >
                  <option value="">Select a port…</option>
                  {ports.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                  {serialPath && !ports.includes(serialPath) && (
                    <option value={serialPath}>{serialPath}</option>
                  )}
                </select>
              </label>
              <label>
                Baud
                <select
                  value={String(d.baud ?? 9600)}
                  onChange={(e) => patch({ baud: Number(e.target.value) })}
                >
                  {BAUD_RATES.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Or type a device path
              <input
                placeholder="/dev/ttyUSB0"
                value={serialPath}
                onChange={(e) => patch({ serial_path: e.target.value })}
              />
            </label>
            <p className="hint">
              Linux needs your user in the <code>dialout</code> group to open USB serial:
              <code> sudo usermod -aG dialout $USER </code>
              then log out and back in.
            </p>
          </>
        )}

        {d.kind === "api" && (
          <>
            <label>
              Base URL
              <input
                placeholder="https://controller.example:8443"
                value={apiUrl}
                onChange={(e) => patch({ api_base_url: e.target.value })}
              />
            </label>
            <label>
              Controller
              <input
                placeholder="unifi, meraki, generic…"
                value={apiCtl}
                onChange={(e) => patch({ api_controller: e.target.value })}
              />
            </label>
            <label>
              Auth profile
              <select
                value={authId}
                onChange={(e) => patch({ auth_profile_id: e.target.value || null })}
              >
                <option value="">none</option>
                {auth.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}

        {d.kind === "local" && (
          <label>
            Shell
            <input value={d.shell ?? "/bin/bash"} onChange={(e) => patch({ shell: e.target.value })} />
          </label>
        )}

        {(d.kind === "ssh" || d.kind === "serial" || d.kind === "local") && (
          <label className="check">
            <input
              type="checkbox"
              checked={Boolean(d.log_session)}
              onChange={(e) => patch({ log_session: e.target.checked })}
            />
            Log this session
          </label>
        )}

        <button type="button" className="linkish" onClick={() => setMore((m) => !m)}>
          {more ? "Hide extra options" : "Vendor, tags, color…"}
        </button>
        {more && (
          <>
            <div className="row">
              <label>
                Vendor / OS
                <select
                  value={d.vendor}
                  onChange={(e) => patch({ vendor: e.target.value as Device["vendor"] })}
                >
                  {VENDORS.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
              <label>
                Accent
                <input value={d.accent ?? ""} onChange={(e) => patch({ accent: e.target.value })} />
              </label>
            </div>
            <label>
              Tags (comma)
              <input
                value={d.tags.join(",")}
                onChange={(e) =>
                  patch({
                    tags: e.target.value
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  })
                }
              />
            </label>
          </>
        )}

        {d.kind === "ssh" && (
          <div className="persist-choice" role="radiogroup" aria-label="Save credentials">
            <label className="check">
              <input
                type="radio"
                name="late-editor-persist"
                checked={persist === "one-time"}
                onChange={() => setPersist("one-time")}
              />
              One-time connection — forget the password when this session closes
            </label>
            <label className="check">
              <input
                type="radio"
                name="late-editor-persist"
                checked={persist === "save"}
                onChange={() => setPersist("save")}
              />
              Save session
            </label>
            {persist === "save" && (
              <label className="check" style={{ marginLeft: 22 }}>
                <input
                  type="checkbox"
                  checked={savePassword}
                  onChange={(e) => setSavePassword(e.target.checked)}
                />
                Save password
              </label>
            )}
          </div>
        )}

        <div className="actions">
          <button className="ghost" onClick={() => setState({ deviceEditor: null })}>
            Cancel
          </button>
          {persist === "save" && (
            <button
              className="ghost"
              onClick={() => {
                const name = d.name.trim() || (d.kind === "serial" ? serialPath || "serial" : d.host || "session");
                const body = {
                  ...d,
                  name,
                  folder: normalizeFolderPath(d.folder),
                  serial_path: d.kind === "serial" ? serialPath || d.serial_path : null,
                  host: d.kind === "ssh" || d.kind === "api" ? d.host : null,
                  port: d.kind === "ssh" ? d.port ?? 22 : null,
                  baud: d.kind === "serial" ? d.baud ?? 9600 : null,
                  api_base_url: d.kind === "api" ? apiUrl : null,
                  auth_profile_id: d.kind === "serial" || d.kind === "local" ? null : authId || null,
                };
                if (d.kind === "ssh") {
                  void saveDeviceWithLogin(body, {
                    username,
                    password: savePassword ? password || undefined : undefined,
                    keyPath: keyPath.trim() || null,
                  });
                } else {
                  void upsertDevice(body);
                }
              }}
            >
              Save
            </button>
          )}
          <button
            ref={connectBtn}
            type="button"
            className="primary"
            onClick={() => {
              const name = d.name.trim() || (d.kind === "serial" ? serialPath || "serial" : d.host || "session");
              const body = {
                ...d,
                name,
                folder: normalizeFolderPath(d.folder),
                serial_path: d.kind === "serial" ? serialPath || d.serial_path : null,
                host: d.kind === "ssh" || d.kind === "api" ? d.host : null,
                port: d.kind === "ssh" ? d.port ?? 22 : null,
                baud: d.kind === "serial" ? d.baud ?? 9600 : null,
                api_base_url: d.kind === "api" ? apiUrl : null,
                auth_profile_id: d.kind === "serial" || d.kind === "local" ? null : authId || null,
              };
              if (d.kind === "ssh") {
                const saveSession = persist === "save";
                void openSession(body, undefined, undefined, {
                  host: body.host ?? undefined,
                  port: body.port ?? 22,
                  username,
                  password: password || undefined,
                  keyPath: keyPath.trim() || null,
                  saveSession,
                  savePassword: saveSession && savePassword,
                  name,
                  vendor: d.vendor,
                  logSession: Boolean(d.log_session),
                });
                return;
              }
              if (d.kind === "local") {
                const go = async () => {
                  if (persist === "save") {
                    await upsertDevice(body);
                  }
                  await openLocal(d.shell ?? undefined, {
                    deviceId: persist === "save" ? body.id : undefined,
                    logSession: Boolean(d.log_session),
                    name: body.name,
                  });
                  setState({ deviceEditor: null });
                };
                void go();
                return;
              }
              void upsertDevice(body).then(() => void openSession(body));
            }}
          >
            Connect
          </button>
        </div>
      </div>
    </div>
  );
}
