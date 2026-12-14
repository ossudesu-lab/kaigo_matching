// Azure OpenAI（Microsoft Foundry に置いたモデル）の呼び出し。
//
// ── なぜ足したか ──
// 企業の現場では「AIは自社の Azure 契約の中で使う」という前提になっていることが多い。
// Anthropic・ローカル（Ollama）と同じ eval で測れるようにして、
// 呼び先を変えたときに抽出の質・時間・費用がどう変わるかを比べる。
//
// クラウド版（anthropic.js）・ローカル版（ollama.js）と同じ形で呼べるようにしてある。
// 呼び分けは llm.js が担当し、extract.js と eval は llm.js だけを見る。
//
// 必要な環境変数（キーはサーバー側にだけ置く。クライアントには出さない）:
//   AZURE_OPENAI_ENDPOINT  Foundry のリソースの URL（例: https://xxx.openai.azure.com/）
//   AZURE_OPENAI_API_KEY   そのリソースのキー
//   AZURE_OPENAI_REASONING_EFFORT  任意。推論モデルの「どれだけ考えるか」（minimal / low / medium / high）
//
// モデル名には Foundry で付けた「デプロイ名」を渡す（例: "gpt-5-mini"）。
// Azure ではモデルそのものではなく、自分で置いたデプロイを名指しで呼ぶため。

// v1 API（api-version の指定が要らない形）を使う。
const API_PATH = "/openai/v1/chat/completions";

// 出力の上限。抽出JSONも連絡文も短いが、gpt-5 系のような推論モデルは
// 答える前に「考える」ぶんのトークンもこの上限から使う。
// 1024 だと考えるだけで使い切り、本文が空で返ることがあるため、他より大きく取る。
// 上限を超えた場合は、空の答えを成功扱いにせず、理由つきで失敗させる（下の finish_reason の判定）。
const MAX_COMPLETION_TOKENS = 4096;

// クラウドなので数十秒で返るはず。詰まったときに eval 全体を止めないよう打ち切る。
const TIMEOUT_MS = Number(process.env.AZURE_OPENAI_TIMEOUT_MS || 120000);

const REASONING_EFFORTS = new Set(["minimal", "low", "medium", "high"]);

/**
 * 貼り付けられた URL から、呼び出しの土台になる部分（https://ホスト名）だけを取り出す。
 * Foundry の画面には「…/openai/v1/」「…/api/projects/…」など末尾の違う URL が出るので、
 * どれを貼っても同じ所を呼ぶようにする。
 */
export function normalizeEndpoint(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("AZURE_OPENAI_ENDPOINT is not set");
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`AZURE_OPENAI_ENDPOINT が URL として読めません: ${raw.slice(0, 80)}`);
  }
  if (url.protocol !== "https:") {
    throw new Error("AZURE_OPENAI_ENDPOINT は https:// で始まる URL にしてください");
  }
  return url.origin;
}

/** 送る中身を組み立てる。テストで中身を確かめられるよう、通信から切り離してある。 */
export function buildRequestBody(prompt, deployment, reasoningEffort) {
  const body = {
    model: deployment,
    messages: [{ role: "user", content: prompt }],
    max_completion_tokens: MAX_COMPLETION_TOKENS,
  };
  // temperature は送らない。gpt-5 系の推論モデルは既定値以外を受け付けないため。
  // 他のモデルと条件をそろえる意味でも、各社の既定値のまま測る。
  if (reasoningEffort) {
    if (!REASONING_EFFORTS.has(reasoningEffort)) {
      throw new Error(
        `AZURE_OPENAI_REASONING_EFFORT は ${[...REASONING_EFFORTS].join(" / ")} のどれかにしてください: ${reasoningEffort}`
      );
    }
    body.reasoning_effort = reasoningEffort;
  }
  return body;
}

/**
 * プロンプトを1つ投げてテキストを受け取る。
 *
 * JSON モード（response_format）は使っていない。Anthropic 版もプロンプトの指示だけで
 * JSON を返させているので、条件をそろえるため。Ollama 版だけ format:"json" を付けている点は
 * 比較を語るときに明示すること。
 *
 * @param {string} prompt
 * @param {string} deployment  Foundry のデプロイ名（例: "gpt-5-mini"）
 * @param {(u:{input_tokens:number,output_tokens:number})=>void} [onUsage]
 */
export async function callAzureOpenAI(prompt, deployment, onUsage) {
  const base = normalizeEndpoint(process.env.AZURE_OPENAI_ENDPOINT);
  const key = process.env.AZURE_OPENAI_API_KEY;
  if (!key) throw new Error("AZURE_OPENAI_API_KEY is not set");

  const body = buildRequestBody(prompt, deployment, process.env.AZURE_OPENAI_REASONING_EFFORT);

  const res = await fetch(`${base}${API_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "api-key": key,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!res.ok) {
    // 応答本文にキーは含まれないが、念のため先頭だけに絞って出す。
    const text = await res.text().catch(() => "");
    throw new Error(`azure-openai ${res.status}: ${text.slice(0, 300)}`);
  }

  const data = await res.json();

  // Azure は prompt_tokens / completion_tokens で返す。
  // completion_tokens には推論（考えた）ぶんも含まれ、そのぶんも課金される。
  // 費用を正しく見積もるため、推論ぶんを分けずにそのまま出力トークンとして数える。
  if (onUsage && data.usage) {
    onUsage({
      input_tokens: data.usage.prompt_tokens ?? 0,
      output_tokens: data.usage.completion_tokens ?? 0,
    });
  }

  const choice = data?.choices?.[0];
  const text = choice?.message?.content;

  // 上限で打ち切られたときは、空や途中までの答えを成功扱いにしない。
  // 推論モデルでは「考えるだけで上限を使い切った」場合に本文が空で返る。
  if (choice?.finish_reason === "length") {
    const reasoning = data?.usage?.completion_tokens_details?.reasoning_tokens;
    throw new Error(
      `azure-openai: 出力が上限（${MAX_COMPLETION_TOKENS}トークン）で打ち切られました` +
        (reasoning != null ? `（うち推論 ${reasoning}）` : "")
    );
  }
  if (typeof text !== "string" || !text.trim()) {
    throw new Error(`azure-openai: 想定外の応答形式: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return text.trim();
}
