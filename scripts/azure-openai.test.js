// Azure OpenAI 呼び出し（api/_lib/azure-openai.js）のテスト。
//
// 本物の API は呼ばない。fetch を差し替えて、
// 「何を送っているか」「返ってきたものをどう扱うか」だけを確かめる。
// 鍵も課金も要らないので、Foundry にモデルを置く前から回せる。
//
//   node --test scripts/*.test.js

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  callAzureOpenAI,
  normalizeEndpoint,
  buildRequestBody,
} from "../api/_lib/azure-openai.js";
import { callLLM, isAzure, isLocal, bareModelName } from "../api/_lib/llm.js";

const realFetch = globalThis.fetch;
const savedEnv = {};
const ENV_KEYS = [
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_REASONING_EFFORT",
];

// 最後に送られたリクエストを覚えておく偽の fetch。
let lastRequest;
function fakeFetch(responseBody, { status = 200 } = {}) {
  globalThis.fetch = async (url, init) => {
    lastRequest = { url, init, body: JSON.parse(init.body) };
    return new Response(
      typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody),
      { status, headers: { "Content-Type": "application/json" } }
    );
  };
}

function okResponse(content, extra = {}) {
  return {
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 120, completion_tokens: 80 },
    ...extra,
  };
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.AZURE_OPENAI_ENDPOINT = "https://example-res.openai.azure.com/";
  process.env.AZURE_OPENAI_API_KEY = "test-key-not-real";
  delete process.env.AZURE_OPENAI_REASONING_EFFORT;
  lastRequest = undefined;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

// ── 呼び分け ──

test("azure: で始まるモデル名だけが Azure 扱いになる", () => {
  assert.equal(isAzure("azure:gpt-5-mini"), true);
  assert.equal(isAzure("claude-haiku-4-5"), false);
  assert.equal(isAzure("ollama:qwen2.5:7b"), false);
  assert.equal(isLocal("azure:gpt-5-mini"), false);
  assert.equal(bareModelName("azure:gpt-5-mini"), "gpt-5-mini");
  assert.equal(bareModelName("ollama:qwen2.5:7b"), "qwen2.5:7b");
  assert.equal(bareModelName("claude-haiku-4-5"), "claude-haiku-4-5");
});

test("callLLM は azure: のとき Azure を呼び、デプロイ名だけを渡す", async () => {
  fakeFetch(okResponse('{"kyotaku":"テスト居宅"}'));
  const out = await callLLM("記録文", "azure:gpt-5-mini");
  assert.equal(out, '{"kyotaku":"テスト居宅"}');
  assert.equal(lastRequest.body.model, "gpt-5-mini");
});

// ── URL ──

test("Foundry の画面のどの URL を貼っても、同じ所を呼ぶ", () => {
  const base = "https://example-res.openai.azure.com";
  assert.equal(normalizeEndpoint("https://example-res.openai.azure.com/"), base);
  assert.equal(normalizeEndpoint("https://example-res.openai.azure.com"), base);
  assert.equal(normalizeEndpoint("https://example-res.openai.azure.com/openai/v1/"), base);
  assert.equal(normalizeEndpoint("  https://example-res.openai.azure.com/  "), base);
  assert.equal(
    normalizeEndpoint("https://example-res.services.ai.azure.com/api/projects/proj"),
    "https://example-res.services.ai.azure.com"
  );
});

test("URL が無い・読めない・https でないときは、はっきり失敗する", () => {
  assert.throws(() => normalizeEndpoint(undefined), /AZURE_OPENAI_ENDPOINT is not set/);
  assert.throws(() => normalizeEndpoint(""), /AZURE_OPENAI_ENDPOINT is not set/);
  assert.throws(() => normalizeEndpoint("example-res"), /URL として読めません/);
  assert.throws(() => normalizeEndpoint("http://example-res.openai.azure.com"), /https/);
});

// ── 送る中身 ──

test("v1 API に、キーをヘッダーで付けて送る", async () => {
  fakeFetch(okResponse("{}"));
  await callAzureOpenAI("記録文", "gpt-5-mini");
  assert.equal(lastRequest.url, "https://example-res.openai.azure.com/openai/v1/chat/completions");
  assert.equal(lastRequest.init.method, "POST");
  assert.equal(lastRequest.init.headers["api-key"], "test-key-not-real");
  // キーを URL に載せない（ログに残りやすいため）
  assert.equal(lastRequest.url.includes("test-key-not-real"), false);
});

test("temperature は送らず、出力の上限を付ける", () => {
  const body = buildRequestBody("記録文", "gpt-5-mini");
  assert.equal(body.model, "gpt-5-mini");
  assert.deepEqual(body.messages, [{ role: "user", content: "記録文" }]);
  assert.equal("temperature" in body, false);
  assert.equal(typeof body.max_completion_tokens, "number");
  assert.equal("reasoning_effort" in body, false);
});

test("推論の度合いは、環境変数で指定したときだけ送る", async () => {
  process.env.AZURE_OPENAI_REASONING_EFFORT = "low";
  fakeFetch(okResponse("{}"));
  await callAzureOpenAI("記録文", "gpt-5-mini");
  assert.equal(lastRequest.body.reasoning_effort, "low");
});

test("推論の度合いに知らない値を入れたら、送る前に止める", () => {
  assert.throws(() => buildRequestBody("記録文", "gpt-5-mini", "max"), /minimal \/ low \/ medium \/ high/);
});

test("キーが無ければ、通信する前に止める", async () => {
  delete process.env.AZURE_OPENAI_API_KEY;
  let called = false;
  globalThis.fetch = async () => { called = true; };
  await assert.rejects(callAzureOpenAI("記録文", "gpt-5-mini"), /AZURE_OPENAI_API_KEY is not set/);
  assert.equal(called, false);
});

// ── 返ってきたものの扱い ──

test("トークン数を Anthropic と同じ形で返す（推論ぶんは出力に含めたまま）", async () => {
  fakeFetch(
    okResponse("{}", {
      usage: {
        prompt_tokens: 300,
        completion_tokens: 900,
        completion_tokens_details: { reasoning_tokens: 700 },
      },
    })
  );
  let usage;
  await callAzureOpenAI("記録文", "gpt-5-mini", (u) => { usage = u; });
  assert.deepEqual(usage, { input_tokens: 300, output_tokens: 900 });
});

test("前後の空白は落として返す", async () => {
  fakeFetch(okResponse('\n  {"care":"要介護2"}  \n'));
  assert.equal(await callAzureOpenAI("記録文", "gpt-5-mini"), '{"care":"要介護2"}');
});

test("上限で打ち切られたら、空の答えを成功扱いにせず失敗させる", async () => {
  fakeFetch({
    choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }],
    usage: {
      prompt_tokens: 300,
      completion_tokens: 4096,
      completion_tokens_details: { reasoning_tokens: 4096 },
    },
  });
  await assert.rejects(callAzureOpenAI("記録文", "gpt-5-mini"), /上限.*打ち切られました（うち推論 4096）/);
});

test("本文が空なら、失敗させる", async () => {
  fakeFetch(okResponse(""));
  await assert.rejects(callAzureOpenAI("記録文", "gpt-5-mini"), /想定外の応答形式/);
});

test("HTTP エラーは、状態コードと本文の先頭つきで失敗させる", async () => {
  fakeFetch({ error: { code: "DeploymentNotFound", message: "not found" } }, { status: 404 });
  await assert.rejects(callAzureOpenAI("記録文", "gpt-5-mini"), /azure-openai 404: .*DeploymentNotFound/);
});

test("クォータ超え（429）も、そのまま失敗として上げる（eval 側の再試行に任せる）", async () => {
  fakeFetch({ error: { code: "429", message: "Rate limit" } }, { status: 429 });
  await assert.rejects(callAzureOpenAI("記録文", "gpt-5-mini"), /azure-openai 429/);
});
