// LLM呼び出しの入口。クラウド（Anthropic・Azure OpenAI）とローカル（Ollama）を呼び分ける。
//
// 呼び分けはモデル名だけで決まる:
//   "ollama:qwen2.5:7b" → ローカル（Ollama）
//   "azure:gpt-5-mini"  → Azure OpenAI（":" の後ろは Foundry のデプロイ名）
//   それ以外            → クラウド（Anthropic）
//
// 環境変数 MODEL_EXTRACT / MODEL_DRAFT を変えるだけで切り替わる。コード変更は不要。
// 未設定なら従来どおりクラウドなので、既存の動作は変わらない。
//
// ── この形にした理由 ──
// 介護記録を外部APIに送れない施設では、同じアプリを施設内のローカルLLMで
// 動かせる必要がある。「測るためだけにローカル対応した」のではなく、
// 本番の実行経路として切り替えられることに意味がある。

import { callAnthropic } from "./anthropic.js";
import { callOllama } from "./ollama.js";
import { callAzureOpenAI } from "./azure-openai.js";

const OLLAMA_PREFIX = "ollama:";
const AZURE_PREFIX = "azure:";

/** そのモデルがローカル実行かどうか。 */
export function isLocal(model) {
  return typeof model === "string" && model.startsWith(OLLAMA_PREFIX);
}

/** そのモデルが Azure OpenAI 経由かどうか。 */
export function isAzure(model) {
  return typeof model === "string" && model.startsWith(AZURE_PREFIX);
}

/** 表示用・呼び出し用。"ollama:qwen2.5:7b" → "qwen2.5:7b"、"azure:gpt-5-mini" → "gpt-5-mini" */
export function bareModelName(model) {
  if (isLocal(model)) return model.slice(OLLAMA_PREFIX.length);
  if (isAzure(model)) return model.slice(AZURE_PREFIX.length);
  return model;
}

/**
 * プロンプトを1つ投げてテキストを受け取る。
 * 引数と戻り値は呼び先によらず同じ形。
 *
 * @param {string} prompt
 * @param {string} model
 * @param {(u:{input_tokens:number,output_tokens:number})=>void} [onUsage]
 */
export async function callLLM(prompt, model, onUsage) {
  if (isLocal(model)) return callOllama(prompt, bareModelName(model), onUsage);
  if (isAzure(model)) return callAzureOpenAI(prompt, bareModelName(model), onUsage);
  return callAnthropic(prompt, model, onUsage);
}
