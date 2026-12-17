import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import type { SshCryptoSettings } from "../types";
import "./AdvancedSshSettings.css";

export const AUTOMATIC_SSH_CRYPTO: SshCryptoSettings = {
  key_exchange: [],
  host_keys: [],
  require_post_quantum: false,
};

interface SshAlgorithms {
  keyExchange: string[];
  hostKeys: string[];
}

type AlgorithmLoad =
  | { state: "loading" }
  | { state: "ready"; algorithms: SshAlgorithms }
  | { state: "error"; message: string };

function isAlgorithmList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
}

export function AdvancedSshSettings({
  value,
  onChange,
}: {
  value: SshCryptoSettings;
  onChange: (value: SshCryptoSettings) => void;
}) {
  const [load, setLoad] = useState<AlgorithmLoad>({ state: "loading" });
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await rpc.call<Partial<SshAlgorithms>>("ssh.algorithms", undefined, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!isAlgorithmList(result?.keyExchange) || !isAlgorithmList(result?.hostKeys)) {
          throw new Error("Unexpected OpenSSH algorithm list.");
        }
        setLoad({
          state: "ready",
          algorithms: {
            keyExchange: [...new Set(result.keyExchange)],
            hostKeys: [...new Set(result.hostKeys)],
          },
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        setLoad({ state: "error", message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => controller.abort();
  }, [refresh]);

  const algorithms = load.state === "ready" ? load.algorithms : undefined;
  return (
    <div className="ssh-advanced">
      <p className="hint">
        These settings apply to new SSH connections. Late still checks server fingerprints.
        Empty lists use OpenSSH defaults. Adding algorithms limits negotiation to your selections, in the order shown.
      </p>
      <div role="status">
        {load.state === "loading" && <p className="hint">Reading algorithms from the installed OpenSSH client…</p>}
        {load.state === "error" && (
          <p className="hint warn">Could not read OpenSSH algorithms. {load.message}</p>
        )}
      </div>
      {load.state === "error" && (
        <button type="button" className="ghost" onClick={() => {
          setLoad({ state: "loading" });
          setRefresh((n) => n + 1);
        }}>
          Retry detection
        </button>
      )}
      <label className="check">
        <input
          type="checkbox"
          checked={value.require_post_quantum}
          aria-describedby="ssh-pq-help"
          onChange={(event) => onChange({ ...value, require_post_quantum: event.target.checked })}
        />
        Require post-quantum key exchange
      </label>
      <p className="hint" id="ssh-pq-help">
        Use only hybrid post-quantum key exchange supported by OpenSSH. If you set a custom key exchange list,
        it must contain a supported hybrid algorithm that the server also accepts.
      </p>
      <AlgorithmList
        label="Key exchange"
        selected={value.key_exchange}
        supported={algorithms?.keyExchange}
        onChange={(key_exchange) => onChange({ ...value, key_exchange })}
      />
      <AlgorithmList
        label="Server host key signatures"
        selected={value.host_keys}
        supported={algorithms?.hostKeys}
        onChange={(host_keys) => onChange({ ...value, host_keys })}
      />
      <button
        type="button"
        className="ghost"
        disabled={!value.key_exchange.length && !value.host_keys.length && !value.require_post_quantum}
        onClick={() => onChange(AUTOMATIC_SSH_CRYPTO)}
      >
        Reset to automatic
      </button>
    </div>
  );
}

function AlgorithmList({
  label,
  selected,
  supported,
  onChange,
}: {
  label: string;
  selected: string[];
  supported?: string[];
  onChange: (list: string[]) => void;
}) {
  const [candidate, setCandidate] = useState("");
  const available = supported?.filter((algorithm) => !selected.includes(algorithm)) ?? [];
  const choice = available.includes(candidate) ? candidate : "";

  function move(index: number, target: number) {
    if (target < 0 || target >= selected.length) return;
    const next = [...selected];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }

  return (
    <fieldset className="ssh-algorithm-list">
      <legend>{label}</legend>
      {selected.length ? (
        <ol>
          {selected.map((algorithm, index) => (
            <li key={algorithm}>
              <div className="ssh-algorithm-row">
                <code>{algorithm}</code>
                {supported && !supported.includes(algorithm) && (
                  <span className="hint warn">Unavailable in installed OpenSSH</span>
                )}
                <div className="ssh-algorithm-actions">
                  <button type="button" className="ghost" aria-label={`Move ${algorithm} up`}
                    aria-disabled={index === 0} onClick={() => move(index, index - 1)}>
                    Up
                  </button>
                  <button type="button" className="ghost" aria-label={`Move ${algorithm} down`}
                    aria-disabled={index === selected.length - 1} onClick={() => move(index, index + 1)}>
                    Down
                  </button>
                  <button type="button" className="ghost" aria-label={`Remove ${algorithm}`}
                    onClick={() => onChange(selected.filter((entry) => entry !== algorithm))}>
                    Remove
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p className="hint">Automatic</p>
      )}
      <div className="url-check">
        <label>
          Available algorithms
          <select value={choice} disabled={!available.length} onChange={(event) => setCandidate(event.target.value)}>
            <option value="">
              {available.length ? "Select an algorithm" : supported ? "No algorithms to add" : "Availability unknown"}
            </option>
            {available.map((algorithm) => <option key={algorithm} value={algorithm}>{algorithm}</option>)}
          </select>
        </label>
        <button type="button" className="ghost" disabled={!choice} onClick={() => {
          onChange([...selected, choice]);
          setCandidate("");
        }}>
          Add
        </button>
      </div>
    </fieldset>
  );
}
