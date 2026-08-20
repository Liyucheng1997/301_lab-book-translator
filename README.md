# 📖 外语阅读 · 点词即查

一个外语书籍阅读网站：导入 TXT / EPUB 书籍，**点击单词**即可看到大模型生成的语境释义、音标、发音、例句、记忆方法和配图入口；**划选句子**即可获得结合语境的翻译和语法讲解；一键把生词加入生词本。

**🔗 在线使用：<https://reader.liyucheng.me>**（书和生词本都存在你自己浏览器的 IndexedDB 里；查词后端三选一：本机 claude CLI / 浏览器直连 Anthropic（Key 只存本机）/ OpenAI 兼容接口）

## 查词后端（自动探测）

1. **本机 Claude Code 反代**（默认）：在线页面直接调用本机 `http://127.0.0.1:8787`，走 Claude Code 订阅额度。
2. **同源服务器或访问者本机服务**：反代地址留空时，探测同源服务器及本机 `localhost:3302` 是否带 claude CLI。
3. **Anthropic 直连**：设置里填 Key 后由浏览器直接请求 Anthropic，Key 只存 localStorage、不经过任何中间服务器；Key 留空则由服务器代查（用服务器的 `ANTHROPIC_API_KEY` 环境变量）。
4. **OpenAI 兼容接口**（DeepSeek 等）：经服务器代理转发，Key 随请求传递、服务器不保存。

## 启动

```bash
npm install
npm start
```

然后浏览器打开 http://localhost:3302

## 首次使用

1. 点右上角 **设置**，选择大模型服务商：
   - **本地 Claude Code 反代（默认，推荐）**：走你已登录的 Claude Code **订阅额度**。默认反代地址为 `http://127.0.0.1:8787`，未启用反代鉴权时 API Key 填 `unused`；模型填别名即可：`haiku`（最快最省，推荐）/ `sonnet` / `opus`。
   - **Anthropic 官方 API**：按量计费。填 API Key，模型如 `claude-opus-5` 或更便宜的 `claude-haiku-4-5`。若本机已配置 `ANTHROPIC_API_KEY` 环境变量，Key 可留空。
   - **OpenAI 兼容接口**：适用于 DeepSeek、通义千问、Kimi、智谱等，需要填 Base URL（例如 `https://api.deepseek.com/v1`）、Key 和模型名。
2. 点「测试连接」确认可用，保存。
3. 回到 **书架**，把 `.txt` 或 `.epub` 文件拖进上传区（先选好书的语言）。
4. 打开书开始阅读：
   - **点击单词** → 右侧卡片显示：语境释义、词典原形、音标、词性、其他意思、双例句、记忆方法、emoji、🔊 真人发音（浏览器 TTS）、🖼 图片搜索、⭐ 加入生词本。
   - **划选一句话** → 弹出工具条 → 「翻译/解释」给出意译、直译、语法讲解、重点词组、文化背景；也可直接朗读。
   - 已加入生词本的词在正文中会有下划线标记。

## 功能说明

| 功能 | 说明 |
|------|------|
| 书架 | 支持多本书，记住每本书的阅读进度（章节+位置） |
| 查词缓存 | 查过的词存在本地，再点秒开、不重复消耗额度；卡片里可「重新查询」 |
| 生词本 | 搜索、发音、删除、**遮住释义自测**、导出 CSV（可导入 Anki/Excel） |
| 朗读 | 使用浏览器内置 TTS，按书的语言自动选择发音 |
| 多语言 | 英/日/法/德/西/意/韩/俄/葡（日语韩语等无空格语言也能自动分词） |

## 关于速度

本地 Claude Code 模式每次查词都要新起一个 `claude` 进程，单次约 **10-20 秒**（进程启动 + 模型生成）。这是走订阅额度的代价。想要更快就切到 Anthropic 官方 API 或 DeepSeek 等接口（1-3 秒）。查过的词有本地缓存，第二次点击是秒开的。

服务器对本地 CLI 做了并发限制（同时最多 3 个进程），并且用 `--system-prompt` 替换了默认系统提示、禁用了工具与 MCP，尽量压缩每次调用的额度开销。

## 数据与隐私

- 书籍、生词本、查词缓存全部存在 **你自己浏览器的 IndexedDB** 里；API Key 存在 localStorage。
- 服务器只在本机运行，负责把查词请求转发给你配置的大模型接口，不经过任何第三方。

## 技术结构

```
server.js        本地服务器：静态托管 + /api/lookup 大模型代理
                 三种后端：本地 claude -p（订阅额度）/ Anthropic SDK / OpenAI 兼容
public/
  index.html     单页应用（书架/阅读/生词本/设置）
  app.js         阅读器、Intl.Segmenter 分词、查词卡片、生词本、IndexedDB
  epub.js        零依赖 EPUB 解析（浏览器原生 DecompressionStream 解压）
  style.css      样式
```
