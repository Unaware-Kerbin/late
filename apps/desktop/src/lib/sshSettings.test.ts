import assert from "node:assert/strict";
import { test } from "node:test";
import { coerceSettings } from "../types";

test("SSH settings retain algorithm order from the camelCase daemon response", () => {
  const settings = coerceSettings({
    sshCrypto: {
      keyExchange: ["future-kex", "curve25519-sha256"],
      hostKeys: ["rsa-sha2-256", "ssh-ed25519"],
      requirePostQuantum: true,
    },
  });
  assert.deepEqual(settings?.ssh_crypto, {
    key_exchange: ["future-kex", "curve25519-sha256"],
    host_keys: ["rsa-sha2-256", "ssh-ed25519"],
    require_post_quantum: true,
  });
});

test("SSH settings accept snake_case and preserve automatic defaults for older responses", () => {
  assert.deepEqual(coerceSettings({
    ssh_crypto: { key_exchange: [], host_keys: [], require_post_quantum: false },
  })?.ssh_crypto, { key_exchange: [], host_keys: [], require_post_quantum: false });
  assert.equal(coerceSettings({})?.ssh_crypto, undefined);
});
