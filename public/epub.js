// 极简 EPUB 解析器：用浏览器原生 DecompressionStream 解压 zip，
// 读取 OPF spine，把每个章节抽取成 { title, paragraphs[] }
(function () {
  const td = new TextDecoder("utf-8");

  function readU16(view, off) { return view.getUint16(off, true); }
  function readU32(view, off) { return view.getUint32(off, true); }

  async function inflateRaw(bytes) {
    const ds = new DecompressionStream("deflate-raw");
    const stream = new Blob([bytes]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  // 解析 zip 中央目录，返回 Map<文件名, {offset, compSize, method}>
  function parseCentralDirectory(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // 从尾部找 EOCD 签名 0x06054b50
    let eocd = -1;
    const minPos = Math.max(0, bytes.length - 65558);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (readU32(view, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd === -1) throw new Error("不是有效的 zip/epub 文件");
    const count = readU16(view, eocd + 10);
    let pos = readU32(view, eocd + 16);
    const entries = new Map();
    for (let i = 0; i < count; i++) {
      if (readU32(view, pos) !== 0x02014b50) break;
      const method = readU16(view, pos + 10);
      const compSize = readU32(view, pos + 20);
      const nameLen = readU16(view, pos + 28);
      const extraLen = readU16(view, pos + 30);
      const commentLen = readU16(view, pos + 32);
      const localOffset = readU32(view, pos + 42);
      const name = td.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)).replace(/\\/g, "/");
      entries.set(name, { localOffset, compSize, method });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readEntry(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const p = entry.localOffset;
    if (readU32(view, p) !== 0x04034b50) throw new Error("zip 本地头损坏");
    const nameLen = readU16(view, p + 26);
    const extraLen = readU16(view, p + 28);
    const start = p + 30 + nameLen + extraLen;
    const data = bytes.subarray(start, start + entry.compSize);
    if (entry.method === 0) return data;
    if (entry.method === 8) return inflateRaw(data);
    throw new Error("不支持的 zip 压缩方式: " + entry.method);
  }

  function parseXml(text) {
    return new DOMParser().parseFromString(text, "application/xml");
  }

  // 相对路径解析：base 是 OPF 所在目录
  function resolvePath(baseDir, href) {
    href = decodeURIComponent(href.split("#")[0]);
    const parts = (baseDir ? baseDir + "/" + href : href).split("/");
    const out = [];
    for (const part of parts) {
      if (part === "." || part === "") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return out.join("/");
  }

  function extractChapter(html, fallbackTitle) {
    // 用 text/html 解析容错性最好
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script,style,nav").forEach((n) => n.remove());
    let title = "";
    const h = doc.querySelector("h1,h2,h3");
    if (h) title = h.textContent.trim().replace(/\s+/g, " ");
    const paragraphs = [];
    const blocks = doc.body ? doc.body.querySelectorAll("p,blockquote,li,h1,h2,h3,h4") : [];
    for (const el of blocks) {
      // 跳过嵌套重复（li 里的 p 等）
      if (el.parentElement && el.parentElement.closest("p,blockquote,li")) continue;
      const t = el.textContent.replace(/\s+/g, " ").trim();
      if (t) paragraphs.push(t);
    }
    if (paragraphs.length === 0 && doc.body) {
      const t = doc.body.textContent.replace(/\s+/g, " ").trim();
      if (t) paragraphs.push(t);
    }
    return { title: title || fallbackTitle, paragraphs };
  }

  async function parseEpub(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const entries = parseCentralDirectory(bytes);

    const containerEntry = entries.get("META-INF/container.xml");
    if (!containerEntry) throw new Error("epub 缺少 container.xml");
    const containerXml = parseXml(td.decode(await readEntry(bytes, containerEntry)));
    const rootfile = containerXml.querySelector("rootfile");
    const opfPath = rootfile.getAttribute("full-path");
    const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";

    const opfEntry = entries.get(opfPath);
    if (!opfEntry) throw new Error("epub 缺少 OPF 文件");
    const opf = parseXml(td.decode(await readEntry(bytes, opfEntry)));

    let bookTitle = "";
    const titleEl = opf.getElementsByTagName("dc:title")[0] || opf.querySelector("title");
    if (titleEl) bookTitle = titleEl.textContent.trim();

    const manifest = new Map();
    for (const item of opf.querySelectorAll("manifest > item")) {
      manifest.set(item.getAttribute("id"), {
        href: item.getAttribute("href"),
        type: item.getAttribute("media-type") || "",
      });
    }

    const chapters = [];
    let idx = 0;
    for (const ref of opf.querySelectorAll("spine > itemref")) {
      const item = manifest.get(ref.getAttribute("idref"));
      if (!item || !/html|xml/.test(item.type)) continue;
      const filePath = resolvePath(opfDir, item.href);
      const entry = entries.get(filePath);
      if (!entry) continue;
      idx++;
      try {
        const html = td.decode(await readEntry(bytes, entry));
        const ch = extractChapter(html, `第 ${idx} 节`);
        if (ch.paragraphs.length) chapters.push(ch);
      } catch (e) {
        console.warn("章节解析失败", filePath, e);
      }
    }
    if (!chapters.length) throw new Error("没有从 epub 中解析出正文内容");
    return { title: bookTitle, chapters };
  }

  // TXT：按空行分段，每 150 段切一个部分
  function parseTxt(text, filename) {
    const rawParas = text
      .split(/\r?\n\s*\r?\n|\r?\n/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (!rawParas.length) throw new Error("文本文件是空的");
    const chapters = [];
    const SIZE = 150;
    for (let i = 0; i < rawParas.length; i += SIZE) {
      chapters.push({
        title: rawParas.length > SIZE ? `第 ${Math.floor(i / SIZE) + 1} 部分` : filename,
        paragraphs: rawParas.slice(i, i + SIZE),
      });
    }
    return { title: filename, chapters };
  }

  window.BookParser = { parseEpub, parseTxt };
})();
