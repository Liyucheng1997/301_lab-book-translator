// 外语书籍阅读网站 - 本地服务器
// 职责：1) 托管 public/ 静态页面  2) 把查词/翻译请求代理给大模型 API
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(here, "public");
const PORT = process.env.PORT || 3302;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// ---------- 提示词 ----------

function wordPrompt({ word, sentence, bookLang, nativeLang }) {
  return `你是一位精通${bookLang}的外语老师，学生的母语是${nativeLang}。请分析下面这个词在句子中的用法。

单词：${word}
所在句子：${sentence || "（无上下文）"}

严格只输出一个 JSON 对象（不要 markdown 代码块，不要任何其他文字），字段如下：
{
  "word": "原词",
  "lemma": "词典原形（如动词不定式、名词单数；与原词相同则重复）",
  "phonetic": "国际音标，如 /ˈwɜːrd/（若该语言不常用 IPA 则给注音/罗马音）",
  "pos": "词性（用${nativeLang}）",
  "translation": "结合上面句子语境的${nativeLang}释义（最贴切的一个意思，简洁）",
  "otherMeanings": "该词的其他常见意思，用${nativeLang}简要列出",
  "sentenceGloss": "所在句子中这个词组/搭配的整体理解（一句话）",
  "examples": [
    { "text": "例句1（${bookLang}，日常实用）", "translation": "例句1的${nativeLang}翻译" },
    { "text": "例句2（${bookLang}，不同用法）", "translation": "例句2的${nativeLang}翻译" }
  ],
  "mnemonic": "记忆方法：词根词缀拆解、联想、谐音等，用${nativeLang}讲，2-3句话，实用有趣",
  "emoji": "1-3个最能代表这个词含义的 emoji",
  "imageQuery": "适合搜索该词形象图片的简短英文查询词"
}`;
}

function sentencePrompt({ sentence, context, bookLang, nativeLang }) {
  return `你是一位精通${bookLang}的外语老师，学生的母语是${nativeLang}。请翻译并讲解下面这个句子（来自一本书，注意结合上下文语境）。

${context ? `上下文：${context}\n` : ""}要讲解的句子：${sentence}

严格只输出一个 JSON 对象（不要 markdown 代码块，不要任何其他文字），字段如下：
{
  "translation": "结合语境的地道${nativeLang}翻译",
  "literal": "直译（帮助理解结构；若与意译几乎相同可写\\"同上\\"）",
  "explanation": "讲解：句子结构/语法点/时态/从句等，用${nativeLang}，3-5句话，条理清晰",
  "keyPhrases": [
    { "phrase": "句中的重点词组或搭配", "meaning": "${nativeLang}意思" }
  ],
  "culture": "文化背景或习惯用法说明（没有则写空字符串）"
}`;
}

// ---------- 大模型调用 ----------

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("模型未返回 JSON：" + text.slice(0, 200));
  return JSON.parse(text.slice(start, end + 1));
}

async function callAnthropic({ apiKey, model, prompt }) {
  // 不填 key 时走环境变量 ANTHROPIC_API_KEY / ant 登录凭据
  const client = apiKey ? new Anthropic({ apiKey }) : new Anthropic();
  const response = await client.messages.create({
    model: model || "claude-opus-5",
    max_tokens: 4000,
    output_config: { effort: "low" }, // 查词是简单任务，低耗时优先
    messages: [{ role: "user", content: prompt }],
  });
  let text = "";
  for (const block of response.content) {
    if (block.type === "text") text += block.text;
  }
  return text;
}

async function callOpenAICompat({ apiKey, baseUrl, model, prompt }) {
  if (!baseUrl) throw new Error("请在设置中填写 OpenAI 兼容接口的 Base URL");
  const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey || ""}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.3,
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`接口返回 ${res.status}：${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text) throw new Error("接口返回内容为空");
  return text;
}

async function handleLookup(body) {
  const { provider, apiKey, baseUrl, model, task, payload } = body;
  let prompt;
  if (task === "word") prompt = wordPrompt(payload);
  else if (task === "sentence") prompt = sentencePrompt(payload);
  else if (task === "ping") prompt = '请只输出一个 JSON：{"ok": true}';
  else throw new Error("未知任务类型：" + task);

  const text =
    provider === "openai"
      ? await callOpenAICompat({ apiKey, baseUrl, model, prompt })
      : await callAnthropic({ apiKey, model, prompt });
  return extractJson(text);
}

function friendlyError(err) {
  if (/Could not resolve authentication/i.test(err.message || ""))
    return "还没有配置 API Key，请点击右上角「设置」填写（Anthropic 或 OpenAI 兼容接口均可）";
  if (err instanceof Anthropic.AuthenticationError) return "API Key 无效，请到「设置」检查";
  if (err instanceof Anthropic.RateLimitError) return "请求太频繁，稍后再试（触发限流）";
  if (err instanceof Anthropic.BadRequestError) return "请求参数有误：" + err.message;
  if (err instanceof Anthropic.APIConnectionError) return "无法连接到大模型服务，请检查网络";
  if (err instanceof Anthropic.APIError) return `大模型服务错误（${err.status}）：${err.message}`;
  return err.message || String(err);
}

// ---------- HTTP 服务 ----------

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (urlPath === "/") urlPath = "/index.html";
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream" });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
      } catch (e) {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === "POST" && req.url === "/api/lookup") {
    try {
      const body = await readBody(req);
      const result = await handleLookup(body);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, data: result }));
    } catch (err) {
      console.error("[lookup]", err);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: friendlyError(err) }));
    }
    return;
  }
  if (req.method === "GET") {
    serveStatic(req, res);
    return;
  }
  res.writeHead(405).end();
});

server.listen(PORT, () => {
  console.log(`外语阅读网站已启动：http://localhost:${PORT}`);
});
