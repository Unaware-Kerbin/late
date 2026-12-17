import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendSessionPrebuffer,
  DaemonRpc,
  encodeTermDataFrame,
  encodeTermInputFrame,
  MAX_SESSION_PREBUFFER_BYTES,
  parseTermDataFrame,
  isCancelled,
  isConnectError,
  isHostKeyError,
  RpcError,
} from "./rpc";

test("algorithm policy errors do not ask the operator to trust another host key", () => {
  for (const message of [
    "ssh: The pinned ssh-ed25519 host key is excluded by Advanced SSH settings.",
    "ssh: The server presents none of the host key types selected in Advanced SSH settings.",
  ]) {
    assert.equal(isHostKeyError(new RpcError(message, -32000)), null);
  }
  assert.equal(isHostKeyError(new RpcError("host key mismatch for router", -32022))?.mismatch, true);
});

test("aborted and timed-out RPCs hand late successes to their cleanup callback", async (t) => {
  type Request = { id: number; method: string };
  let receive: (result: Request) => void;
  let onMessage: (event: { data: string }) => void;
  class TestSocket {
    static OPEN = 1;
    readyState = TestSocket.OPEN;
    onopen?: () => void;
    set onmessage(handler: typeof onMessage) {
      onMessage = handler;
    }
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      receive(JSON.parse(raw));
    }
  }
  const previousSocket = globalThis.WebSocket;
  globalThis.WebSocket = TestSocket as unknown as typeof WebSocket;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { setTimeout, clearTimeout, lateRuntime: { token: async () => "test-token" } },
  });
  t.after(() => {
    globalThis.WebSocket = previousSocket;
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const client = new DaemonRpc();
  const closed: string[] = [];
  const onLateResult = (session: string) => closed.push(session);
  const nextRequest = () => new Promise<Request>((resolve) => {
    receive = resolve;
  });
  const reply = (id: number, result: string) => onMessage({ data: JSON.stringify({ id, result }) });

  let sent = nextRequest();
  const controller = new AbortController();
  const cancelled = client.call("session.open", {}, { signal: controller.signal, onLateResult });
  const rejected = assert.rejects(cancelled, /cancelled/);
  const first = await sent;
  controller.abort();
  await rejected;

  sent = nextRequest();
  const completed = client.call("session.open", {}, { onLateResult });
  const second = await sent;
  reply(first.id, "cancelled session");
  reply(second.id, "attached session");
  assert.equal(await completed, "attached session");

  sent = nextRequest();
  const timedOut = client.call("session.open", {}, { timeoutMs: 5, onLateResult });
  const timedOutRejection = assert.rejects(timedOut, /RPC timeout: session.open/);
  const third = await sent;
  await timedOutRejection;
  reply(third.id, "timed-out session");
  assert.deepEqual(closed, ["cancelled session", "timed-out session"]);
});

test("encodeTermInputFrame is sessionId NUL payload, not JSON-RPC", () => {
  const buf = encodeTermInputFrame("a1b2c3d4-e5f6-7890-abcd-ef1234567890", "sh");
  const z = buf.indexOf(0);
  assert.equal(z, 36);
  assert.equal(new TextDecoder().decode(buf.subarray(0, z)), "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
  assert.equal(new TextDecoder().decode(buf.subarray(z + 1)), "sh");
  assert.equal(buf.includes(0x7b), false, "must not be a JSON object");
});

test("parseTermDataFrame round-trips stdout bytes", () => {
  const payload = new TextEncoder().encode("ArubaOS-CX\r\n");
  const frame = encodeTermDataFrame("a1b2c3d4-e5f6-7890-abcd-ef1234567890", payload);
  const parsed = parseTermDataFrame(frame);
  assert.ok(parsed);
  assert.equal(parsed.sessionId, "a1b2c3d4-e5f6-7890-abcd-ef1234567890");
  assert.equal(new TextDecoder().decode(parsed.bytes), "ArubaOS-CX\r\n");
  assert.equal(parseTermDataFrame(new Uint8Array([1, 2, 3])), null);
});

test("isConnectError surfaces Unable to Connect timeout/refused without secrets", () => {
  const timeout = new RpcError("Unable to Connect to 192.0.2.1: connection timed out", -32030, {
    code: "unable_to_connect",
    kind: "unable_to_connect",
    host: "192.0.2.1",
    reason: "connection timed out",
    cause: "timeout",
  });
  const got = isConnectError(timeout);
  assert.ok(got);
  assert.equal(got.cause, "timeout");
  assert.equal(got.host, "192.0.2.1");
  assert.equal(got.reason, "connection timed out");
  assert.equal(got.reason.includes("password"), false);

  const refused = isConnectError(new RpcError("Connection refused"));
  assert.ok(refused);
  assert.equal(refused.cause, "refused");

  const cancelled = isConnectError(new RpcError("cancelled"));
  assert.equal(cancelled, null);
  assert.equal(isCancelled(new RpcError("cancelled")), true);
  assert.equal(isCancelled(new Error("other")), false);

  const hostKey = isConnectError(
    new RpcError("host key untrusted for 10.1.0.12", -32021, {
      code: "host_key_untrusted",
      kind: "host_key_untrusted",
      host: "10.1.0.12",
      presented: "SHA256:abc",
    }),
  );
  assert.equal(hostKey, null);
});

test("isConnectError treats session.open RPC timeout as Unable to Connect", () => {
  const got = isConnectError(new RpcError("RPC timeout: session.open"));
  assert.ok(got);
  assert.equal(got.cause, "timeout");
});

test("appendSessionPrebuffer keeps early banner bytes before pane subscribe", () => {
  const enc = new TextEncoder();
  const a = enc.encode("login: ");
  const b = enc.encode("password: ");
  const merged = appendSessionPrebuffer(a, b);
  assert.equal(new TextDecoder().decode(merged), "login: password: ");
});

test("appendSessionPrebuffer caps to trailing tail", () => {
  const first = new Uint8Array(MAX_SESSION_PREBUFFER_BYTES);
  first.fill(0x41);
  const chunk = new Uint8Array([0x5a, 0x5a, 0x5a]);
  const out = appendSessionPrebuffer(first, chunk);
  assert.equal(out.length, MAX_SESSION_PREBUFFER_BYTES);
  assert.equal(out[out.length - 1], 0x5a);
  assert.equal(out[out.length - 2], 0x5a);
  assert.equal(out[out.length - 3], 0x5a);
});
