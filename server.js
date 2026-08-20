// 外语书籍阅读网站 - 本地服务器
// 职责：1) 托管 public/ 静态页面  2) 把查词/翻译请求代理给大模型 API
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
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
  let s = String(text || "").trim();
  // 1) 去掉 markdown 代码围栏（模型经常会加 ```json）
  const fence = s.indexOf("```");
  if (fence !== -1) {
    const rest = s.slice(fence + 3);
    const nl = rest.indexOf("\n");
    const close = rest.lastIndexOf("```");
    if (nl !== -1 && close > nl) s = rest.slice(nl + 1, close).trim();
  }
  // 2) 截取最外层大括号
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1) {
    throw new Error("模型没有返回 JSON：" + s.slice(0, 200));
  }
  const body = s.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch (e) {
    // 3) 容错：去掉对象/数组结尾多余的逗号后再试一次
    try {
      return JSON.parse(body.replace(/,(\s*[}\]])/g, "$1"));
    } catch {}
    const err = new Error("模型返回的 JSON 不合法：" + e.message);
    err.badJson = true;
    throw err;
  }
}

async function callAnthropic({ apiKey, baseUrl, model, prompt }) {
  // 不填 key 时走环境变量 ANTHROPIC_API_KEY / ant 登录凭据;baseUrl 可指向 Anthropic 兼容反代
  const opts = {};
  if (apiKey) opts.apiKey = apiKey;
  if (baseUrl) opts.baseURL = baseUrl.replace(/\/+$/, "");
  const client = new Anthropic(opts);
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

// ---------- 本地 Claude Code CLI（走订阅额度，不消耗 API 余额） ----------
// 用 `claude -p` 以无头方式跑一次问答：prompt 从 stdin 传入（避免命令行转义/长度限制），
// 用 --system-prompt 替换默认系统提示、禁用工具与 MCP，尽量压缩每次调用的开销。
const CLI_SYSTEM_PROMPT =
  "You are a JSON API for a language-learning app. Output only one raw JSON object. " +
  "No markdown fences, no commentary, no preamble.";

// 一个空目录作为工作目录，避免 CLI 去读取项目里的 CLAUDE.md 等上下文
const CLI_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "reader-cli-"));

// 解析 claude 可执行文件的绝对路径。
// 不能用 spawn 的 shell:true —— Windows 下它不会给参数加引号，带空格的 system prompt 会被拆散。
let cliBinary = null;
function resolveClaudeBinary() {
  if (cliBinary) return cliBinary;
  const isWin = process.platform === "win32";
  const out = spawnSync(isWin ? "where" : "which", ["claude"], { encoding: "utf-8" });
  const found = (out.stdout || "").split("\n").map((s) => s.trim()).filter(Boolean)[0];
  if (!found) throw new Error("找不到 claude 命令，请确认已安装 Claude Code 并可在终端运行 `claude`");
  cliBinary = found;
  return cliBinary;
}

let cliRunning = 0;
const cliQueue = [];
const CLI_MAX_CONCURRENT = 3; // 每个 claude 进程都占内存，限制并发

function acquireCliSlot() {
  if (cliRunning < CLI_MAX_CONCURRENT) {
    cliRunning++;
    return Promise.resolve();
  }
  return new Promise((resolve) => cliQueue.push(resolve));
}
function releaseCliSlot() {
  const next = cliQueue.shift();
  if (next) next();
  else cliRunning--;
}

function runClaudeCli({ model, prompt }) {
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      "--output-format", "json",
      "--model", model || "haiku",
      "--system-prompt", CLI_SYSTEM_PROMPT,
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--no-session-persistence",
      "--allowed-tools", "NoToolsAllowed", // 白名单里放一个不存在的工具名 = 禁用全部工具
    ];

    let bin, spawnArgs;
    try {
      bin = resolveClaudeBinary();
    } catch (err) {
      reject(err);
      return;
    }
    if (/\.(cmd|bat)$/i.test(bin)) {
      // .cmd 包装脚本必须经 cmd.exe 启动；用显式参数数组，Node 会正确加引号
      spawnArgs = ["/d", "/s", "/c", bin, ...args];
      bin = process.env.COMSPEC || "cmd.exe";
    } else {
      spawnArgs = args;
    }

    const child = spawn(bin, spawnArgs, {
      cwd: CLI_CWD,
      windowsHide: true,
    });

    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("本地 Claude CLI 超时（90 秒），请重试"));
    }, 90000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(
        err.code === "ENOENT"
          ? "找不到 claude 命令，请确认已安装 Claude Code 并可在终端运行 `claude`"
          : "启动 claude 失败：" + err.message
      ));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`claude 退出码 ${code}：${(stderr || stdout).slice(0, 300)}`));
        return;
      }
      try {
        const envelope = JSON.parse(stdout);
        if (envelope.is_error) {
          reject(new Error("Claude CLI 报错：" + (envelope.result || "未知")));
          return;
        }
        if (!envelope.result) {
          reject(new Error("Claude CLI 未返回内容"));
          return;
        }
        resolve(envelope.result); // 可能带 ```json 围栏，交给 extractJson 处理
      } catch {
        reject(new Error("无法解析 claude 输出：" + stdout.slice(0, 300)));
      }
    });

    child.stdin.write(Buffer.from(prompt, "utf-8"));
    child.stdin.end();
  });
}

async function callClaudeCli(opts) {
  await acquireCliSlot();
  try {
    return await runClaudeCli(opts);
  } finally {
    releaseCliSlot();
  }
}

async function handleLookup(body) {
  const { provider, apiKey, baseUrl, model, task, payload } = body;
  let prompt;
  if (task === "word") prompt = wordPrompt(payload);
  else if (task === "sentence") prompt = sentencePrompt(payload);
  else if (task === "ping") prompt = '请只输出一个 JSON：{"ok": true}';
  else throw new Error("未知任务类型：" + task);

  const call = (p) => {
    if (provider === "cli") return callClaudeCli({ model, prompt: p });
    if (provider === "openai") return callOpenAICompat({ apiKey, baseUrl, model, prompt: p });
    return callAnthropic({ apiKey, baseUrl, model, prompt: p });
  };

  try {
    return extractJson(await call(prompt));
  } catch (err) {
    if (!err.badJson) throw err;
    // 模型偶尔会输出不合法的 JSON（多半是字符串里的引号没转义），重试一次并强调格式
    const retryPrompt = prompt +
      "\n\n重要：上一次的输出不是合法 JSON。请重新输出，务必保证严格合法：" +
      "字符串内部的双引号要用反斜杠转义，不要有多余的逗号，不要加代码块围栏，只输出 JSON 本身。";
    return extractJson(await call(retryPrompt));
  }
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

// CORS:允许部署在 reader.liyucheng.me 的页面调用访问者本机的这个服务(优先走本地 claude 订阅额度)
const ALLOWED_ORIGINS = /^https:\/\/reader\.liyucheng\.me$|^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    // Chrome PNA:允许公网页面访问本机私有网络服务
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
}

// claude CLI 是否可用(缓存);部署在服务器上时通常没有 CLI
let cliOk = null;
function hasCli() {
  if (cliOk !== null) return cliOk;
  try { resolveClaudeBinary(); cliOk = true; } catch { cliOk = false; }
  return cliOk;
}

const server = http.createServer(async (req, res) => {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  if (req.method === "GET" && req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, service: "reader", llm: hasCli() ? "cli" : "none" }));
    return;
  }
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
