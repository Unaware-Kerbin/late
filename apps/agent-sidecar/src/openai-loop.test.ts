import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { daemon } from "./daemon.ts";
import { listLlamaCppModels, listLocalModels, listOllamaModels, vllmRejectsAutoToolChoice } from "./openai-loop.ts";

describe("vLLM tool_choice auto", () => {
  it("retries when the box was started without a tool-call parser", () => {
    const body =
      '{"message":"\\"auto\\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set"}';
    assert.equal(vllmRejectsAutoToolChoice(400, body), true);
    assert.equal(vllmRejectsAutoToolChoice(401, body), false);
    assert.equal(vllmRejectsAutoToolChoice(400, '{"message":"context length"}'), false);
  });
});

it("does not fetch public model catalogs with Cloud AI disabled", async (t) => {
  for (const name of ["LATE_VLLM_BASE", "LATE_OLLAMA_BASE", "LATE_LLAMACPP_BASE"]) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  t.mock.method(daemon, "call", async () => ({
    cloud_chat_enabled: false,
    vllm_base_url: "https://203.0.113.50/v1",
    ollama_base_url: "https://203.0.113.51/v1",
    llama_cpp_base_url: "https://203.0.113.52/v1",
  }));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.deepEqual(await listLocalModels(), []);
  assert.match((await listOllamaModels()).message, /Cloud AI/);
  assert.match((await listLlamaCppModels()).message, /Cloud AI/);
  assert.equal(fetch.mock.callCount(), 0);
});
