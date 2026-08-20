/* 外语阅读 - 主逻辑 */
"use strict";

// ==================== 常量 ====================
const LANG_NAMES = {
  en: "英语", ja: "日语", fr: "法语", de: "德语", es: "西班牙语",
  it: "意大利语", ko: "韩语", ru: "俄语", pt: "葡萄牙语",
};
const TTS_LANGS = {
  en: "en-US", ja: "ja-JP", fr: "fr-FR", de: "de-DE", es: "es-ES",
  it: "it-IT", ko: "ko-KR", ru: "ru-RU", pt: "pt-PT",
};
const SENTENCE_SPLIT = /(?<=[.!?。！？…»”"])\s+|(?<=[。！？])/;

// ==================== IndexedDB ====================
let db;
function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("foreign-reader", 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("books", { keyPath: "id", autoIncrement: true });
      d.createObjectStore("vocab", { keyPath: "id", autoIncrement: true });
      d.createObjectStore("cache", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function idb(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const result = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(result && "result" in result ? result.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const dbAll = (store) => idb(store, "readonly", (s) => s.getAll());
const dbGet = (store, key) => idb(store, "readonly", (s) => s.get(key));
const dbPut = (store, val) => idb(store, "readwrite", (s) => s.put(val));
const dbDel = (store, key) => idb(store, "readwrite", (s) => s.delete(key));

// ==================== 设置 ====================
const DEFAULT_SETTINGS = {
  provider: "cli", apiKey: "", baseUrl: "", model: "haiku", nativeLang: "中文",
};
// 各服务商的默认模型与说明
const PROVIDER_INFO = {
  cli: {
    model: "haiku",
    baseUrl: "http://localhost:8787",
    apiKey: "unused",
    hint: "调用本机的 Claude Code 反代，消耗你的订阅额度。默认地址为 http://localhost:8787，API Key 未启用鉴权时填 unused；模型可填 haiku / sonnet / opus。部分浏览器扩展会拦截 127.0.0.1，因此请优先使用 localhost。浏览器询问本地网络访问权限时请点允许。",
    needsKey: true, needsBaseUrl: true,
  },
  anthropic: {
    model: "claude-opus-5",
    hint: "调用 Anthropic 格式的 API，浏览器直连（Key 只存本机浏览器，不经过任何中间服务器）。API 地址默认官方 https://api.anthropic.com（按量计费）；也可填本机的 claude -p 反代（如 AI 额度 Monitor 的 http://localhost:8787，Key 任意填，走订阅额度）。Key 留空则由服务器用它自己的 ANTHROPIC_API_KEY 环境变量代查。",
    needsKey: true, needsBaseUrl: true,
  },
  openai: {
    model: "deepseek-chat",
    hint: "任何 OpenAI 兼容接口都可以，例如 DeepSeek（https://api.deepseek.com/v1）、通义、Kimi、智谱。需要填 Base URL、Key 和模型名。",
    needsKey: true, needsBaseUrl: true,
  },
};
function getSettings() {
  try {
    const settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem("settings") || "{}") };
    if (settings.provider === "cli" && settings.baseUrl === "http://127.0.0.1:8787") {
      settings.baseUrl = "http://localhost:8787";
      saveSettingsToStorage(settings);
    }
    return settings;
  }
  catch { return { ...DEFAULT_SETTINGS }; }
}
function saveSettingsToStorage(s) { localStorage.setItem("settings", JSON.stringify(s)); }

// ==================== 通用 UI ====================
const $ = (sel) => document.querySelector(sel);
function toast(msg, ms = 2200) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), ms);
}
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function switchView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  $(`#view-${name}`).classList.remove("hidden");
  document.querySelectorAll(".nav-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.nav === name)
  );
  if (name === "vocab") renderVocab();
  if (name === "library") renderLibrary();
  hideSelectionBar();
}
document.querySelectorAll("[data-nav]").forEach((b) =>
  b.addEventListener("click", () => {
    if (b.disabled) return;
    switchView(b.dataset.nav);
  })
);

// ==================== 朗读 TTS ====================
function speak(text, lang) {
  if (!("speechSynthesis" in window)) { toast("此浏览器不支持语音朗读"); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = TTS_LANGS[lang] || lang || "en-US";
  u.rate = 0.92;
  const voice = speechSynthesis.getVoices().find((v) => v.lang.startsWith(u.lang.slice(0, 2)));
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
}
if ("speechSynthesis" in window) speechSynthesis.getVoices(); // 触发声音列表加载

// ==================== API ====================
// 后端探测:① 同源服务器带 claude CLI(本地 npm start) ② 访问者本机 localhost:3302(仅当选了 cli 服务商时
// 才探测——Chrome 会为"公网页面访问本机"弹权限询问,选 cli 即视为同意) ③ 浏览器直连/服务器代理
const LOCAL_ORIGIN = "http://localhost:3302";
let backendInfo = null;
async function probeBackends() {
  if (backendInfo) return backendInfo;
  const probe = async (base, ms) => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), ms);
      const r = await fetch(base + "/api/health", { signal: ctrl.signal });
      clearTimeout(t);
      const h = await r.json();
      return !!(h && h.ok && h.llm === "cli");
    } catch { return false; }
  };
  const serverCli = await probe("", 2500);
  // 12 秒超时:第一次访问需要用户在浏览器的本地网络权限询问上点"允许"
  const localCli = !serverCli && getSettings().provider === "cli" &&
    !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? await probe(LOCAL_ORIGIN, 12000) : false;
  backendInfo = { serverCli, localCli };
  return backendInfo;
}

async function apiLookup(task, payload) {
  const s = getSettings();
  // 本地 Claude Code + 反代地址：浏览器直接调用本机 Anthropic 兼容接口。
  // 地址留空时保留原有的同源服务器 / localhost:3302 自动探测路径。
  if (s.provider === "cli" && s.baseUrl) {
    return anthropicDirect(task, payload, { ...s, apiKey: s.apiKey || "unused" });
  }
  // Anthropic + 已填 Key:浏览器直连,Key 不离开本机
  if (s.provider === "anthropic" && s.apiKey) return anthropicDirect(task, payload, s);

  let base = "";
  if (s.provider === "cli") {
    const b = await probeBackends();
    if (b.serverCli) base = "";
    else if (b.localCli) base = LOCAL_ORIGIN;
    else throw new Error("本地 Claude CLI 不可用：请在本机运行本项目（npm start）后刷新，或在「设置」中改用 Anthropic / OpenAI 兼容接口");
  }
  const res = await fetch(base + "/api/lookup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: s.provider, apiKey: s.apiKey, baseUrl: s.baseUrl, model: s.model,
      task, payload,
    }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "未知错误");
  return data.data;
}

// ---------- 浏览器直连 Anthropic(与 server.js 的提示词保持一致) ----------
function wordPromptClient({ word, sentence, bookLang, nativeLang }) {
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

function sentencePromptClient({ sentence, context, bookLang, nativeLang }) {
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

function extractJsonClient(text) {
  let str = String(text || "").trim();
  const fence = str.indexOf("```");
  if (fence !== -1) {
    const rest = str.slice(fence + 3);
    const nl = rest.indexOf("\n");
    const close = rest.lastIndexOf("```");
    if (nl !== -1 && close > nl) str = rest.slice(nl + 1, close).trim();
  }
  const start = str.indexOf("{");
  const end = str.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("模型没有返回 JSON：" + str.slice(0, 200));
  const bodyStr = str.slice(start, end + 1);
  try {
    return JSON.parse(bodyStr);
  } catch (e) {
    try { return JSON.parse(bodyStr.replace(/,(\s*[}\]])/g, "$1")); } catch {}
    const err = new Error("模型返回的 JSON 不合法：" + e.message);
    err.badJson = true;
    throw err;
  }
}

async function anthropicDirect(task, payload, s) {
  let prompt;
  if (task === "word") prompt = wordPromptClient(payload);
  else if (task === "sentence") prompt = sentencePromptClient(payload);
  else if (task === "ping") prompt = '请只输出一个 JSON：{"ok": true}';
  else throw new Error("未知任务类型：" + task);

  const base = (s.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const call = async (p) => {
    const res = await fetch(base + "/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": s.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({
        model: s.model || "claude-opus-5",
        max_tokens: 4000,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: p }],
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 401) throw new Error("API Key 无效，请到「设置」检查");
      if (res.status === 429) throw new Error("请求太频繁，稍后再试（触发限流）");
      throw new Error(`Anthropic API 返回 ${res.status}：${body.slice(0, 200)}`);
    }
    const data = await res.json();
    return (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  };

  try {
    return extractJsonClient(await call(prompt));
  } catch (err) {
    if (!err.badJson) throw err;
    const retryPrompt = prompt +
      "\n\n重要：上一次的输出不是合法 JSON。请重新输出，务必保证严格合法：" +
      "字符串内部的双引号要用反斜杠转义，不要有多余的逗号，不要加代码块围栏，只输出 JSON 本身。";
    return extractJsonClient(await call(retryPrompt));
  }
}

// ==================== 书架 ====================
async function renderLibrary() {
  const list = $("#bookList");
  list.innerHTML = "";
  const books = await dbAll("books");
  if (!books.length) {
    list.appendChild(el("p", "empty-tip", "书架还是空的，上传一本书开始阅读吧～"));
    return;
  }
  for (const book of books.sort((a, b) => b.addedAt - a.addedAt)) {
    const card = el("div", "book-card");
    card.appendChild(el("h3", "", book.title));
    const total = book.chapters.length;
    const cur = (book.progress?.chapter ?? 0) + 1;
    card.appendChild(el("div", "meta",
      `${LANG_NAMES[book.lang] || book.lang} · ${total} 章 · 读到第 ${cur} 章`));
    const bar = el("div", "progress-bar");
    const fill = el("div");
    fill.style.width = Math.round((cur / total) * 100) + "%";
    bar.appendChild(fill);
    card.appendChild(bar);
    const delBtn = el("button", "book-del", "🗑");
    delBtn.title = "删除这本书";
    delBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`删除《${book.title}》？（生词本不受影响）`)) return;
      await dbDel("books", book.id);
      if (state.book?.id === book.id) { state.book = null; $("#navReader").disabled = true; }
      renderLibrary();
    });
    card.appendChild(delBtn);
    card.addEventListener("click", () => openBook(book.id));
    list.appendChild(card);
  }
}

async function handleFiles(files) {
  const lang = $("#uploadLang").value;
  for (const file of files) {
    try {
      toast(`正在解析 ${file.name} …`, 60000);
      let parsed;
      if (/\.epub$/i.test(file.name)) {
        parsed = await BookParser.parseEpub(await file.arrayBuffer());
      } else {
        parsed = BookParser.parseTxt(await file.text(), file.name.replace(/\.txt$/i, ""));
      }
      const book = {
        title: parsed.title || file.name,
        lang,
        chapters: parsed.chapters,
        addedAt: Date.now(),
        progress: { chapter: 0, scroll: 0 },
      };
      await dbPut("books", book);
      toast(`《${book.title}》已加入书架（${book.chapters.length} 章）`);
    } catch (err) {
      console.error(err);
      toast(`解析 ${file.name} 失败：${err.message}`, 4000);
    }
  }
  renderLibrary();
}

$("#fileInput").addEventListener("change", (e) => {
  handleFiles([...e.target.files]);
  e.target.value = "";
});
const zone = $("#uploadZone");
zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("dragover"); });
zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
zone.addEventListener("drop", (e) => {
  e.preventDefault();
  zone.classList.remove("dragover");
  handleFiles([...e.dataTransfer.files].filter((f) => /\.(txt|epub)$/i.test(f.name)));
});

// ==================== 阅读器 ====================
const state = { book: null, chapter: 0, knownWords: new Set() };

async function loadKnownWords(lang) {
  const vocab = await dbAll("vocab");
  state.knownWords = new Set(
    vocab.filter((v) => v.lang === lang)
      .flatMap((v) => [v.word, v.lemma].filter(Boolean).map((w) => w.toLowerCase()))
  );
}

async function openBook(id) {
  const book = await dbGet("books", id);
  if (!book) return;
  state.book = book;
  state.chapter = book.progress?.chapter ?? 0;
  await loadKnownWords(book.lang);
  $("#navReader").disabled = false;

  const sel = $("#chapterSelect");
  sel.innerHTML = "";
  book.chapters.forEach((ch, i) => {
    const opt = el("option", "", `${i + 1}. ${ch.title.slice(0, 40)}`);
    opt.value = i;
    sel.appendChild(opt);
  });
  switchView("reader");
  renderChapter(state.chapter, book.progress?.scroll ?? 0);
}

function renderChapter(index, scrollTo = 0) {
  const book = state.book;
  if (!book) return;
  state.chapter = Math.max(0, Math.min(index, book.chapters.length - 1));
  $("#chapterSelect").value = state.chapter;
  const ch = book.chapters[state.chapter];
  const container = $("#readerContent");
  container.innerHTML = "";
  container.appendChild(el("h2", "ch-title", ch.title));

  let segmenter = null;
  try { segmenter = new Intl.Segmenter(book.lang, { granularity: "word" }); } catch {}

  ch.paragraphs.forEach((text, pIdx) => {
    if (pIdx === 0 && text === ch.title) return; // 避免标题重复
    const p = el("p");
    p.dataset.p = pIdx;
    if (segmenter) {
      for (const seg of segmenter.segment(text)) {
        if (seg.isWordLike) {
          const span = el("span", "w", seg.segment);
          span.dataset.off = seg.index;
          if (state.knownWords.has(seg.segment.toLowerCase())) span.classList.add("known");
          p.appendChild(span);
        } else {
          p.appendChild(document.createTextNode(seg.segment));
        }
      }
    } else {
      p.textContent = text;
    }
    container.appendChild(p);
  });
  window.scrollTo(0, scrollTo);
  saveProgress();
}

function saveProgress() {
  const book = state.book;
  if (!book) return;
  book.progress = { chapter: state.chapter, scroll: window.scrollY };
  dbPut("books", book);
}
let scrollTimer;
window.addEventListener("scroll", () => {
  if (!state.book || $("#view-reader").classList.contains("hidden")) return;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(saveProgress, 800);
});

$("#chapterSelect").addEventListener("change", (e) => renderChapter(+e.target.value));
$("#prevChapter").addEventListener("click", () => renderChapter(state.chapter - 1));
$("#nextChapter").addEventListener("click", () => renderChapter(state.chapter + 1));

let fontSize = +(localStorage.getItem("fontSize") || 19);
function applyFontSize() {
  $("#readerContent").style.fontSize = fontSize + "px";
  localStorage.setItem("fontSize", fontSize);
}
$("#fontSmaller").addEventListener("click", () => { fontSize = Math.max(13, fontSize - 1); applyFontSize(); });
$("#fontBigger").addEventListener("click", () => { fontSize = Math.min(30, fontSize + 1); applyFontSize(); });
applyFontSize();

// 从段落中取出包含某个字符位置的句子
function sentenceAt(paragraph, offset) {
  const parts = paragraph.split(SENTENCE_SPLIT).filter(Boolean);
  let pos = 0;
  for (const part of parts) {
    const start = paragraph.indexOf(part, pos);
    const end = start + part.length;
    if (offset >= start && offset < end) return part.trim();
    pos = end;
  }
  return paragraph.slice(0, 240);
}

// 点击单词
$("#readerContent").addEventListener("click", (e) => {
  const span = e.target.closest(".w");
  if (!span) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return; // 正在划选句子时不触发查词
  document.querySelectorAll(".w.active").forEach((w) => w.classList.remove("active"));
  span.classList.add("active");
  const pIdx = +span.parentElement.dataset.p;
  const paragraph = state.book.chapters[state.chapter].paragraphs[pIdx];
  const sentence = sentenceAt(paragraph, +span.dataset.off);
  lookupWord(span.textContent, sentence);
});

// ==================== 划选句子 ====================
const selBar = $("#selectionBar");
let currentSelection = null;

function hideSelectionBar() { selBar.classList.add("hidden"); }

document.addEventListener("mouseup", (e) => {
  if (e.target.closest && e.target.closest("#selectionBar")) return;
  setTimeout(() => {
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : "";
    if (!text || text.length < 2 || sel.isCollapsed ||
        !$("#readerContent").contains(sel.anchorNode)) {
      hideSelectionBar();
      return;
    }
    currentSelection = text;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    selBar.classList.remove("hidden");
    const barW = selBar.offsetWidth || 200;
    selBar.style.left = Math.max(8, Math.min(window.innerWidth - barW - 8,
      rect.left + rect.width / 2 - barW / 2)) + "px";
    selBar.style.top = Math.max(8, rect.top - 46) + "px";
  }, 10);
});

$("#selTranslate").addEventListener("click", () => {
  if (!currentSelection) return;
  hideSelectionBar();
  lookupSentence(currentSelection);
});
$("#selSpeak").addEventListener("click", () => {
  if (!currentSelection) return;
  speak(currentSelection, state.book?.lang);
});

// ==================== 侧边卡片 ====================
const panel = $("#panel");
$("#panelClose").addEventListener("click", () => {
  panel.classList.add("hidden");
  document.querySelectorAll(".w.active").forEach((w) => w.classList.remove("active"));
});

function showPanel(title) {
  $("#panelTitle").textContent = title;
  panel.classList.remove("hidden");
  const body = $("#panelBody");
  body.innerHTML = "";
  return body;
}
function showLoading(body, msg) {
  const box = el("div", "loading");
  box.appendChild(el("div", "spinner"));
  box.appendChild(el("div", "", msg));
  // 本地 CLI 每次要新起一个 claude 进程，先把等待时间说清楚
  if (getSettings().provider === "cli") {
    box.appendChild(el("div", "cache-tip", "本地 Claude Code 模式，通常需要 10-20 秒"));
  }
  body.appendChild(box);
  return box;
}
function showError(body, msg) {
  body.innerHTML = "";
  body.appendChild(el("div", "error-box", "😥 " + msg));
}

// ---------- 查词 ----------
async function lookupWord(word, sentence, bypassCache = false) {
  const book = state.book;
  const lang = book?.lang || "en";
  const body = showPanel("查词");
  const loading = showLoading(body, `正在查「${word}」…`);

  const cacheKey = `${lang}::${word.toLowerCase()}`;
  try {
    let data, fromCache = false;
    if (!bypassCache) {
      const cached = await dbGet("cache", cacheKey);
      if (cached) { data = cached.data; fromCache = true; }
    }
    if (!data) {
      data = await apiLookup("word", {
        word, sentence,
        bookLang: LANG_NAMES[lang] || lang,
        nativeLang: getSettings().nativeLang,
      });
      await dbPut("cache", { key: cacheKey, data, at: Date.now() });
    }
    loading.remove();
    renderWordCard(body, data, { word, sentence, lang, fromCache });
  } catch (err) {
    showError(body, err.message);
  }
}

function renderWordCard(body, d, ctx) {
  body.innerHTML = "";
  const head = el("div", "wc-head");
  head.appendChild(el("span", "wc-word", d.word || ctx.word));
  if (d.phonetic) head.appendChild(el("span", "wc-phonetic", d.phonetic));
  if (d.emoji) head.appendChild(el("span", "wc-emoji", d.emoji));
  const speakBtn = el("button", "icon-btn", "🔊");
  speakBtn.title = "朗读";
  speakBtn.addEventListener("click", () => speak(d.lemma || d.word || ctx.word, ctx.lang));
  head.appendChild(speakBtn);
  body.appendChild(head);

  if (d.lemma && d.lemma !== d.word) {
    body.appendChild(el("div", "wc-context", `原形：${d.lemma}`));
  }
  if (d.pos) body.appendChild(el("span", "wc-pos", d.pos));
  body.appendChild(el("div", "wc-translation", d.translation || ""));
  if (d.sentenceGloss) body.appendChild(el("div", "wc-context", d.sentenceGloss));

  if (d.otherMeanings) {
    const sec = el("div", "wc-section");
    sec.appendChild(el("h4", "", "其他常见意思"));
    sec.appendChild(el("div", "", d.otherMeanings));
    body.appendChild(sec);
  }

  if (Array.isArray(d.examples) && d.examples.length) {
    const sec = el("div", "wc-section");
    sec.appendChild(el("h4", "", "例句"));
    for (const ex of d.examples) {
      const box = el("div", "wc-example");
      const line = el("div", "ex-text");
      line.textContent = ex.text + " ";
      const b = el("button", "icon-btn", "🔊");
      b.addEventListener("click", () => speak(ex.text, ctx.lang));
      line.appendChild(b);
      box.appendChild(line);
      box.appendChild(el("div", "ex-trans", ex.translation || ""));
      sec.appendChild(box);
    }
    body.appendChild(sec);
  }

  if (d.mnemonic) {
    const sec = el("div", "wc-section");
    sec.appendChild(el("h4", "", "记忆方法"));
    sec.appendChild(el("div", "mnemonic", d.mnemonic));
    body.appendChild(sec);
  }

  if (ctx.sentence) {
    const sec = el("div", "wc-section");
    sec.appendChild(el("h4", "", "书中语境"));
    sec.appendChild(el("div", "wc-context", `“${ctx.sentence}”`));
    body.appendChild(sec);
  }

  const actions = el("div", "wc-actions");
  const addBtn = el("button", "btn primary small", "⭐ 加入生词本");
  addBtn.addEventListener("click", async () => {
    await dbPut("vocab", {
      word: d.word || ctx.word, lemma: d.lemma || "", phonetic: d.phonetic || "",
      pos: d.pos || "", translation: d.translation || "", mnemonic: d.mnemonic || "",
      examples: d.examples || [], context: ctx.sentence || "",
      lang: ctx.lang, bookTitle: state.book?.title || "", addedAt: Date.now(),
    });
    state.knownWords.add((d.word || ctx.word).toLowerCase());
    if (d.lemma) state.knownWords.add(d.lemma.toLowerCase());
    addBtn.textContent = "✓ 已加入";
    addBtn.disabled = true;
    updateVocabCount();
    document.querySelectorAll(".w.active").forEach((w) => w.classList.add("known"));
    toast("已加入生词本");
  });
  actions.appendChild(addBtn);

  const query = d.imageQuery || d.word || ctx.word;
  const imgLink = el("a", "btn small", "🖼 看图片");
  imgLink.href = "https://www.bing.com/images/search?q=" + encodeURIComponent(query);
  imgLink.target = "_blank";
  actions.appendChild(imgLink);
  body.appendChild(actions);

  if (ctx.fromCache) {
    const tip = el("div", "cache-tip");
    tip.append("⚡ 来自本地缓存 · ");
    const re = el("a", "", "重新查询");
    re.addEventListener("click", () => lookupWord(ctx.word, ctx.sentence, true));
    tip.appendChild(re);
    body.appendChild(tip);
  }
}

// ---------- 句子翻译 ----------
async function lookupSentence(sentence) {
  const book = state.book;
  const lang = book?.lang || "en";
  const body = showPanel("句子翻译 · 讲解");
  showLoading(body, "正在结合语境翻译…");

  // 取所在段落做上下文
  let context = "";
  const ch = book?.chapters[state.chapter];
  if (ch) {
    const para = ch.paragraphs.find((p) => p.includes(sentence.slice(0, 50)));
    if (para && para !== sentence) context = para.slice(0, 600);
  }

  try {
    const d = await apiLookup("sentence", {
      sentence, context,
      bookLang: LANG_NAMES[lang] || lang,
      nativeLang: getSettings().nativeLang,
    });
    body.innerHTML = "";

    const orig = el("div", "wc-example");
    const line = el("div", "ex-text");
    line.textContent = sentence + " ";
    const b = el("button", "icon-btn", "🔊");
    b.addEventListener("click", () => speak(sentence, lang));
    line.appendChild(b);
    orig.appendChild(line);
    body.appendChild(orig);

    body.appendChild(el("div", "wc-translation", d.translation || ""));
    if (d.literal && d.literal !== "同上") {
      const sec = el("div", "wc-section");
      sec.appendChild(el("h4", "", "直译"));
      sec.appendChild(el("div", "wc-context", d.literal));
      body.appendChild(sec);
    }
    if (d.explanation) {
      const sec = el("div", "wc-section");
      sec.appendChild(el("h4", "", "讲解"));
      sec.appendChild(el("div", "", d.explanation));
      body.appendChild(sec);
    }
    if (Array.isArray(d.keyPhrases) && d.keyPhrases.length) {
      const sec = el("div", "wc-section");
      sec.appendChild(el("h4", "", "重点词组"));
      for (const kp of d.keyPhrases) {
        const box = el("div", "wc-example");
        box.appendChild(el("div", "ex-text", kp.phrase));
        box.appendChild(el("div", "ex-trans", kp.meaning || ""));
        sec.appendChild(box);
      }
      body.appendChild(sec);
    }
    if (d.culture) {
      const sec = el("div", "wc-section");
      sec.appendChild(el("h4", "", "文化背景"));
      sec.appendChild(el("div", "mnemonic", d.culture));
      body.appendChild(sec);
    }
  } catch (err) {
    showError(body, err.message);
  }
}

// ==================== 生词本 ====================
async function updateVocabCount() {
  const vocab = await dbAll("vocab");
  $("#vocabCount").textContent = vocab.length;
}

async function renderVocab() {
  const list = $("#vocabList");
  list.innerHTML = "";
  const q = $("#vocabSearch").value.trim().toLowerCase();
  let vocab = await dbAll("vocab");
  vocab.sort((a, b) => b.addedAt - a.addedAt);
  if (q) {
    vocab = vocab.filter((v) =>
      v.word.toLowerCase().includes(q) ||
      (v.translation || "").toLowerCase().includes(q) ||
      (v.lemma || "").toLowerCase().includes(q)
    );
  }
  list.classList.toggle("hide-meaning", $("#hideMeaning").checked);
  if (!vocab.length) {
    list.appendChild(el("p", "empty-tip", q ? "没有匹配的生词" : "生词本是空的。阅读时点击单词，再点「加入生词本」。"));
    return;
  }
  for (const v of vocab) {
    const item = el("div", "vocab-item");
    const top = el("div", "vi-top");
    top.appendChild(el("span", "vi-word", v.word));
    if (v.phonetic) top.appendChild(el("span", "vi-phonetic", v.phonetic));
    if (v.pos) top.appendChild(el("span", "wc-pos", v.pos));
    item.appendChild(top);

    const trans = el("div", "vi-trans", v.translation || "");
    trans.addEventListener("click", () => trans.classList.toggle("revealed"));
    item.appendChild(trans);

    if (v.context) {
      const cx = el("div", "vi-context", `“${v.context}” — ${v.bookTitle || ""}`);
      cx.addEventListener("click", () => cx.classList.toggle("revealed"));
      item.appendChild(cx);
    }

    const actions = el("div", "vi-actions");
    const sp = el("button", "btn small", "🔊 发音");
    sp.addEventListener("click", () => speak(v.lemma || v.word, v.lang));
    actions.appendChild(sp);
    const del = el("button", "btn small", "删除");
    del.addEventListener("click", async () => {
      await dbDel("vocab", v.id);
      renderVocab();
      updateVocabCount();
    });
    actions.appendChild(del);
    item.appendChild(actions);
    list.appendChild(item);
  }
}
$("#vocabSearch").addEventListener("input", renderVocab);
$("#hideMeaning").addEventListener("change", renderVocab);

$("#exportVocab").addEventListener("click", async () => {
  const vocab = await dbAll("vocab");
  if (!vocab.length) { toast("生词本是空的"); return; }
  const esc = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;
  const rows = [["单词", "原形", "音标", "词性", "释义", "记忆方法", "书中语境", "来源书籍", "语言"]];
  for (const v of vocab) {
    rows.push([v.word, v.lemma, v.phonetic, v.pos, v.translation, v.mnemonic, v.context, v.bookTitle, LANG_NAMES[v.lang] || v.lang]);
  }
  const csv = "﻿" + rows.map((r) => r.map(esc).join(",")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = "生词本.csv";
  a.click();
  URL.revokeObjectURL(a.href);
});

// ==================== 设置页 ====================
function applyProviderUI(provider) {
  const info = PROVIDER_INFO[provider] || PROVIDER_INFO.anthropic;
  $("#fieldApiKey").style.display = info.needsKey ? "" : "none";
  $("#fieldBaseUrl").style.display = info.needsBaseUrl ? "" : "none";
  $("#setApiKeyLabel").textContent = provider === "cli" ? "反代 API Key（未启用鉴权可填 unused）" : "API Key";
  $("#setBaseUrlLabel").textContent = provider === "cli" ? "本机反代地址" : "Base URL";
  $("#setBaseUrl").placeholder = provider === "cli"
    ? "http://localhost:8787"
    : provider === "anthropic" ? "https://api.anthropic.com" : "例如 https://api.deepseek.com/v1";
  $("#providerHint").textContent = info.hint;
  $("#setModel").placeholder = info.model;
}
function loadSettingsUI() {
  const s = getSettings();
  const info = PROVIDER_INFO[s.provider] || PROVIDER_INFO.anthropic;
  $("#setProvider").value = s.provider;
  $("#setApiKey").value = s.apiKey || info.apiKey || "";
  $("#setBaseUrl").value = s.baseUrl || info.baseUrl || "";
  $("#setModel").value = s.model;
  $("#setNativeLang").value = s.nativeLang;
  applyProviderUI(s.provider);
}
$("#setProvider").addEventListener("change", () => {
  const provider = $("#setProvider").value;
  const info = PROVIDER_INFO[provider] || PROVIDER_INFO.anthropic;
  applyProviderUI(provider);
  $("#setApiKey").value = info.apiKey || "";
  $("#setBaseUrl").value = info.baseUrl || "";
  $("#setModel").value = info.model;
});
$("#saveSettings").addEventListener("click", () => {
  saveSettingsToStorage({
    provider: $("#setProvider").value,
    apiKey: $("#setApiKey").value.trim(),
    baseUrl: $("#setBaseUrl").value.trim(),
    model: $("#setModel").value.trim() ||
      (PROVIDER_INFO[$("#setProvider").value] || PROVIDER_INFO.anthropic).model,
    nativeLang: $("#setNativeLang").value.trim() || "中文",
  });
  backendInfo = null; // 服务商可能变了,下次查词重新探测后端
  toast("设置已保存");
});
$("#testSettings").addEventListener("click", async () => {
  $("#saveSettings").click();
  const r = $("#testResult");
  r.textContent = "测试中…";
  r.style.color = "";
  try {
    await apiLookup("ping", {});
    r.textContent = "✓ 连接成功";
    r.style.color = "#27ae60";
  } catch (err) {
    r.textContent = "✗ " + err.message;
    r.style.color = "#c0392b";
  }
});

// ==================== 启动 ====================
(async function init() {
  db = await openDb();
  loadSettingsUI();
  renderLibrary();
  updateVocabCount();
})();
