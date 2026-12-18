import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// 模型接口配置（全部通过仓库 Settings → Secrets and variables → Actions 注入）
// 主接口：
//   Secret  AI_API_KEY
//   Variable AI_BASE_URL   例：https://ark.cn-beijing.volces.com/api/v3
//   Variable AI_MODEL      例：doubao-seed-2-1-lite-260915
//   Variable AI_FALLBACK_MODELS  可选，主接口上的备用模型，逗号分隔
// 备用接口（可选，主接口连不上时自动切到它）：
//   Secret  AI_API_KEY_2
//   Variable AI_BASE_URL_2 例：https://api.deepseek.com
//   Variable AI_MODEL_2    例：deepseek-chat
// ima 知识库（可选，配了就每题先检索内部资料再作答）：
//   Secret  IMA_CLIENT_ID / IMA_API_KEY（https://ima.qq.com/agent-interface 获取）
//   Variable IMA_KB_ID  可选，默认宋昊陽（lei）的知识库
const CONTACT = 'lei.song@quacent.com';
const ATTEMPTS = 3;
const BACKOFF_MS = [3000, 8000];
const GH_TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const IMA_CID = process.env.IMA_CLIENT_ID;
const IMA_KEY = process.env.IMA_API_KEY;
const IMA_KB = process.env.IMA_KB_ID || 'ima_kb_GF7pCYzB';

const trimSlash = (s) => String(s || '').replace(/\/+$/, '');

function buildProviders() {
  const list = [];
  const primaryBase = trimSlash(process.env.AI_BASE_URL || 'https://models.github.ai/inference');
  const primaryKey = process.env.AI_API_KEY || GH_TOKEN;
  const primaryModel = process.env.AI_MODEL || 'openai/gpt-4.1-mini';
  const fallbackModels = (process.env.AI_FALLBACK_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  list.push({
    name: 'primary',
    base: primaryBase,
    key: primaryKey,
    models: [primaryModel, ...fallbackModels.filter((m) => m !== primaryModel)],
  });

  if (process.env.AI_BASE_URL_2 && process.env.AI_API_KEY_2) {
    list.push({
      name: 'secondary',
      base: trimSlash(process.env.AI_BASE_URL_2),
      key: process.env.AI_API_KEY_2,
      models: [process.env.AI_MODEL_2 || 'deepseek-chat'],
    });
  } else {
    console.log('未配置备用接口（AI_BASE_URL_2 / AI_API_KEY_2），只走主接口');
  }
  // 主备顺序可配：AI_PROVIDER_ORDER=2,1 或 secondary,primary 表示先走备用接口
  const alias = { '1': 'primary', '2': 'secondary' };
  const order = (process.env.AI_PROVIDER_ORDER || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((n) => alias[n] || n);
  if (order.length) {
    const picked = order.map((n) => list.find((p) => p.name === n)).filter(Boolean);
    const rest = list.filter((p) => !picked.includes(p));
    return [...picked, ...rest];
  }
  return list;
}

const PROVIDERS = buildProviders();

const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const issue = event.issue;
if (!issue) {
  console.log('没有 issue 载荷，退出');
  process.exit(0);
}
const comment = event.comment || null;

// ---------- 评论准入：只回“新提的问题”，不接闲聊、不接自己人 ----------
const ANSWER_MARKERS = ['🤖 我是宋磊的 AI 分身', '资料检索自宋磊的 ima 知识库'];
const TRIVIAL = /^(ok|okay|thanks|thankyou|thx|great|nice|good|收到|明白了|明白|好的|好|谢谢|感谢|多谢|辛苦|已阅)[\s!！。.,，~👍🙏❤🤝]*$/i;

function looksLikeQuestion(body) {
  const text = String(body || '')
    .replace(/^>.*$/gm, ' ')
    .replace(/@[\w-]+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return false;
  if (ANSWER_MARKERS.some((m) => text.includes(m))) return false; // 已有回答/资料补充，不接
  if (TRIVIAL.test(text.replace(/\s/g, ''))) return false; // 纯客套
  if (text.length < 12 && !/[?？]/.test(text)) return false; // 太短且不是提问
  return true;
}

if (comment && !looksLikeQuestion(comment.body)) {
  console.log('这条评论不像新提问，跳过');
  process.exit(0);
}

let persona = '';
try {
  persona = fs.readFileSync('persona.md', 'utf8');
} catch {
  console.log('找不到 persona.md');
  process.exit(1);
}

let systemPrompt = `${persona}

---
# 本次运行规则（优先级最高）
- 这是 GitHub issue 里的一次公开问答。只回答问题本身，不要复述人设。
- 用提问者的语言回答（中文问就中文答，英文问就英文答）。
- 正文控制在 300 字以内，先给结论。不要"首先/其次/综上所述"。
- 遇到硬边界问题（报价数字、交期承诺、合同条款、客户信息、法律税务结论、评价他人、政治宗教）：一句话说明不能代表本人回答，并给出 ${CONTACT}。
- 数字类参数只用 persona.md“参数底稿”里出现过的值；没有就说“这个得按项目算”，不要给估值或区间。
- 绝不编造数字、客户名、项目名、案例。不确定就说不知道。
- 不要输出 Markdown 标题（#），不要写"作为一个 AI"。不要输出思考过程。`;

if (comment) {
  systemPrompt += '\n- 这次是 issue 下的追问：只回答这条评论提的新问题，不要重复跟帖里已有的结论，也不要再自我介绍。';
}

const question = comment
  ? `【原 issue 标题】${issue.title}\n\n【原 issue 正文】\n${(issue.body || '').slice(0, 1200) || '（无正文）'}\n\n【最新评论（要回答的是这条）】\n${(comment.body || '').slice(0, 2000)}`
  : `【标题】${issue.title}\n\n【正文】\n${(issue.body || '').slice(0, 4000) || '（无正文）'}`;

const imaText = comment ? `${issue.title} ${issue.body || ''} ${comment.body || ''}` : `${issue.title} ${issue.body || ''}`;
// 检索词优先取“正文 + 评论”：标题里常混着仓库名、项目地名这类词，会让检索方向偏
const imaBodyText = comment ? `${issue.body || ''} ${comment.body || ''}` : `${issue.body || ''}`;

// ---------- ima 知识库检索：关键词命中文档 → 尽量取正文片段 ----------
// 老口径只拿文件名，等于让模型凭标题猜内容；这里改成拿正文片段，取不到才退回文件名。
const IMA_STOP = new Set([
  'the', 'and', 'for', 'with', 'how', 'what', 'please', 'about', 'your', 'our',
  'this', 'that', 'can', 'does', 'need', 'test', 'debug',
  // 测试/流程类噪声词：常出现在标题里，但不代表问题主题
  '测试', '请忽略', '忽略', '联调', '验证', '连通性', '探针', 'probe', 'pro',
  'ask', 'issue', '问题', '咨询', '请问', '一下', '你们', '我们',
  '方舟', '链路', '复测', 'ark', 'deepseek', 'api',
  // 仓库/值班流程自身产生的词：常出现在 issue 标题里，跟提问主题无关
  'github', 'repo', 'readme', 'persona', 'workflow', 'actions', 'commit',
  'branch', '仓库', '分身', '评论', '定时', '值班', '回复', '自动',
  // 中文里没有词边界，切出来的碎句常混着这些虚词，检索价值为零
  '想问', '请问', '怎么', '怎样', '如何', '是否', '可以', '需要', '什么',
  '为什么', '多少', '多久', '有没有', '的话', '现场', '目前', '现在',
  // 英文虚词
  'do', 'you', 'is', 'are', 'it', 'to', 'of', 'in', 'on', 'if', 'be', 'we',
  'they', 'when', 'where', 'which', 'should', 'would', 'could', 'have', 'has', 'not',
]);

// 业务词典：提问里命中这些词，优先拿它当检索词
const IMA_DOMAIN = [
  'SIPs', 'SIP', 'LGSF', 'CSIPs', 'CSST', 'EPS', 'OSB', 'SPF', 'LVL', 'Glulam', 'BIPV',
  'R值', 'U值', '板厚', '装柜', '集装箱', '40HQ', '45HQ', '雪载', '雪荷载', '屋面', '保温',
  '气密', '防水', '门窗', '卫浴', '模块', '结构木', '桁架', '拆图', '出图', '认证',
  'ICC-ES', 'ASTM', 'SIPA', '包装', '单证', '清关', 'DDP', 'CIF', 'FOB', '关税',
  '吊装', '堆放', '坡度', '拼缝', 'spline', '度假屋', 'ADU', 'Granny Flat',
];

// 通用词：这个库里几乎每份资料都带，区分度太低，只在该题没有具体词时才用
const IMA_GENERIC = new Set(['sip', 'sips', 'lgsf', 'eps', 'osb', '板', '模块', '房屋', '建筑', '结构']);

function imaKeywords(text, opts = {}) {
  const src = String(text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[（(][^）)]{0,24}(测试|请忽略|联调|验证|连通性)[^）)]{0,24}[）)]/g, ' ');
  const lower = src.toLowerCase();
  const hits = IMA_DOMAIN.filter((d) => lower.includes(d.toLowerCase()));
  const specific = hits.filter((h) => !IMA_GENERIC.has(h.toLowerCase()));
  const generic = hits.filter((h) => IMA_GENERIC.has(h.toLowerCase()));
  const rawTokens = src
    .split(/[^0-9A-Za-z\u4e00-\u9fa5]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !IMA_STOP.has(s.toLowerCase()));
  // 纯数字，以及“包含噪声词的整体词”（如“链路复测”）都不适合当检索词
  const noisy = (s) =>
    /^\d+$/.test(s) || [...IMA_STOP].some((w) => w.length >= 2 && s.toLowerCase().includes(w));
  const tokens = rawTokens.filter((s) => !noisy(s));
  // 具体词优先（拼缝、防水、装柜…），通用词垫底
  const ordered = opts.genericOnly ? [...generic, ...tokens] : [...specific, ...tokens, ...generic];
  const out = [];
  for (const w of ordered) {
    if (!out.some((x) => x.toLowerCase() === w.toLowerCase())) {
      // “度假屋装柜”这种把已选词拼在一起的整串，不再单独占一个检索位
      const redundant = out.some((x) => w.toLowerCase().includes(x.toLowerCase()));
      if (!redundant) out.push(w);
    }
    if (out.length >= (opts.limit || 4)) break;
  }
  // 兜底：过滤太狠时退回原始词表，绝不出现“没关键词、直接不检索”
  if (!out.length) return rawTokens.slice(0, 3);
  return out;
}

async function imaPost(path, payload) {
  const res = await fetch(`https://ima.qq.com/openapi/wiki/v1/${path}`, {
    method: 'POST',
    headers: {
      'ima-openapi-clientid': IMA_CID,
      'ima-openapi-apikey': IMA_KEY,
      'ima-openapi-ctx': 'ai-twin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`code ${data?.code} ${data?.msg || ''}`);
  return data?.data || {};
}

// 从返回条目里挑一段正文：search_knowledge 返回 highlight_content（命中片段），
// 其余字段名按候选列表兼容，取不到正文才退回文件名。
function pickText(item) {
  for (const k of ['highlight_content', 'content', 'text', 'chunk', 'snippet', 'highlight', 'summary', 'desc']) {
    const v = item?.[k];
    if (typeof v === 'string' && v.trim().length >= 20) return v.trim();
  }
  return '';
}

function listOf(data) {
  if (!data) return [];
  for (const k of ['info_list', 'chunk_list', 'list', 'items', 'chunks']) {
    if (Array.isArray(data[k])) return data[k];
  }
  return [];
}

// 取原文：get_media_info 拿签名 URL → 下载 → 抽纯文本
// 支持：PDF（pdftotext，缺了就当场装 poppler-utils）、docx/pptx/xlsx（解压取 XML 文字）、纯文本
let pdfToolReady = null;
async function ensurePdftotext() {
  if (pdfToolReady !== null) return pdfToolReady;
  try {
    await run('pdftotext', ['-v']);
    pdfToolReady = true;
  } catch {
    try {
      // GitHub runner 上有免密 sudo；装一次约 20–30 秒，只在本轮真遇到 PDF 时才装
      await run('sudo', ['-n', 'apt-get', 'install', '-y', '-qq', 'poppler-utils'], { timeout: 120000 });
      await run('pdftotext', ['-v']);
      pdfToolReady = true;
      console.log('已临时安装 poppler-utils');
    } catch (e) {
      pdfToolReady = false;
      console.log(`poppler-utils 装不上，跳过 PDF：${e.message.split('\n')[0]}`);
    }
  }
  return pdfToolReady;
}

async function fetchDocText(mediaId) {
  const info = await imaPost('get_media_info', { media_id: mediaId });
  const urlInfo = info?.url_info || info?.media_info?.url_info || {};
  const url = urlInfo.url || info?.url || '';
  if (!url) return '';
  const headers = urlInfo.headers && typeof urlInfo.headers === 'object' ? urlInfo.headers : undefined;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!res.ok) return '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) return '';

  const clean = (s) =>
    String(s || '')
      .replace(/\r/g, '\n')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  const tmp = path.join(os.tmpdir(), `ima-${mediaId}.bin`);
  try {
    // PDF：%PDF
    if (buf.subarray(0, 4).toString('latin1') === '%PDF') {
      if (!(await ensurePdftotext())) return '';
      fs.writeFileSync(tmp, buf);
      try {
        const { stdout } = await run('pdftotext', ['-f', '1', '-l', '8', '-enc', 'UTF-8', tmp, '-'], {
          maxBuffer: 8 * 1024 * 1024,
          timeout: 20000,
        });
        return clean(stdout);
      } catch (e) {
        console.log(`pdftotext 不可用或失败：${e.message.split('\n')[0]}`);
        return '';
      }
    }
    // Office 2007+：zip → 取正文 XML
    if (buf[0] === 0x50 && buf[1] === 0x4b) {
      fs.writeFileSync(tmp, buf);
      for (const entry of ['word/document.xml', 'ppt/slides/slide1.xml', 'xl/sharedStrings.xml']) {
        try {
          const { stdout } = await run('unzip', ['-p', tmp, entry], {
            maxBuffer: 8 * 1024 * 1024,
            timeout: 15000,
          });
          const txt = clean(
            stdout
              .replace(/<\/w:p>|<\/a:p>/g, '\n')
              .replace(/<[^>]+>/g, ' ')
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>'),
          );
          if (txt.length >= 40) return txt;
        } catch {
          /* 该格式没有这个条目，继续试下一个 */
        }
      }
      return '';
    }
    // 纯文本类
    const asText = clean(buf.toString('utf8'));
    return /[\u4e00-\u9fa5A-Za-z]{20,}/.test(asText) ? asText : '';
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件不存在就算了 */
    }
  }
}

async function fetchImaContexts(text, bodyText = '') {
  if (!IMA_CID || !IMA_KEY) {
    console.log('未配置 ima（IMA_CLIENT_ID / IMA_API_KEY），跳过资料检索');
    return { docs: [], excerpts: [] };
  }
  // 正文/评论能凑出 2 个以上词就用正文，否则才回退到“标题 + 正文”
  let kws = bodyText.trim() ? imaKeywords(bodyText) : [];
  if (kws.length < 2) kws = imaKeywords(text);
  if (!kws.length) return { docs: [], excerpts: [] };

  const docs = new Map(); // media_id -> title
  const excerpts = []; // { title, text }
  const seenText = new Set();
  let shapeLogged = false;

  async function runPass(passKws) {
    for (const kw of passKws) {
      // 文档检索：返回里带 highlight_content（命中正文片段），标题只是兜底
      try {
        const data = await imaPost('search_knowledge', { knowledge_base_id: IMA_KB, query: kw, cursor: '' });
        const items = listOf(data);
        for (const it of items) {
          const title = String(it.title || '').trim();
          if (!title || it.media_type === 99) continue; // 99 = 文件夹
          if (!docs.has(it.media_id)) docs.set(it.media_id, title);
          const t = pickText(it);
          if (!t && !shapeLogged) {
            // 只记录字段形态，不打印资料内容（仓库是公开的）
            const h = it.highlight_content;
            console.log(
              `ima highlight 形态：type=${typeof h} len=${
                typeof h === 'string' ? h.length : Array.isArray(h) ? h.length : 'n/a'
              }`,
            );
            shapeLogged = true;
          }
          if (t && !seenText.has(t)) {
            seenText.add(t);
            excerpts.push({ title, text: t.slice(0, 700) });
          }
        }
      } catch (e) {
        console.log(`ima 检索「${kw}」失败：${e.message}`);
      }
      if (excerpts.length >= 4) break;
    }
  }

  if (kws.length) await runPass(kws);
  // 具体词没拿到正文时，再用通用词兜一轮（至少能拿到文件名）
  if (!excerpts.length) {
    const genericKws = imaKeywords(bodyText.trim() ? bodyText : text, { genericOnly: true, limit: 3 });
    const extra = genericKws.filter((k) => !kws.some((x) => x.toLowerCase() === k.toLowerCase()));
    if (extra.length) await runPass(extra);
  }

  // 检索接口不给正文（实测 highlight_content 恒为空串），改用 get_media_info 取原文，最多 2 份
  if (!excerpts.length && docs.size) {
    const picked = [...docs.entries()].slice(0, 3);
    for (let i = 0; i < picked.length; i += 1) {
      const [mediaId, title] = picked[i];
      try {
        const full = await fetchDocText(mediaId);
        const head = full.slice(0, 120);
        if (full && !seenText.has(head)) {
          seenText.add(head);
          excerpts.push({ title, text: full.slice(0, 900) });
          console.log(`第 ${i + 1} 份正文已取到，${full.length} 字`);
        } else {
          console.log(`第 ${i + 1} 份没取到可用正文（${full ? '重复' : '空/格式不支持'}）`);
        }
      } catch (e) {
        // 不打印文件名（仓库公开，文件名可能含客户/项目信息）
        console.log(`取第 ${i + 1} 份原文失败：${e.message.split('\n')[0]}`);
      }
      if (excerpts.length >= 2) break;
    }
  }

  const docTitles = [...docs.values()].slice(0, 8);
  const finalExcerpts = excerpts.slice(0, 4);
  console.log(
    `ima 检索关键词：${kws.join(' / ')}；命中文档 ${docTitles.length} 条；正文片段 ${finalExcerpts.length} 段`,
  );
  return { docs: docTitles, excerpts: finalExcerpts };
}

const footer = `\n\n---\n<sub>🤖 我是宋磊的 AI 分身，不是本人。以上内容不构成报价、交期或任何商务承诺。正式询价请联系 ${CONTACT}。</sub>`;

async function postComment(body) {
  const res = await fetch(`https://api.github.com/repos/${REPO}/issues/${issue.number}/comments`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'ai-twin-bot',
    },
    body: JSON.stringify({ body }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`评论发布失败 ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  console.log('评论已发布');
}

async function askModel(provider, model) {
  const res = await fetch(`${provider.base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: question },
      ],
      temperature: 0.4,
      max_tokens: 700,
      stream: false,
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    const err = new Error(`${provider.name}/${model} → HTTP ${res.status}: ${detail}`);
    err.retryable = res.status === 429 || res.status >= 500;
    throw err;
  }

  const data = await res.json();
  const answer = data?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(`${provider.name}/${model} → 返回内容为空: ${JSON.stringify(data).slice(0, 200)}`);
  console.log(`模型 ${provider.name}/${model} 应答成功，长度 ${answer.length}`);
  return answer;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 先查 ima 知识库（优先正文片段，其次文件名），把证据带进上下文，再让模型作答
  let ima = { docs: [], excerpts: [] };
  try {
    ima = await fetchImaContexts(imaText, imaBodyText);
  } catch (e) {
    console.log(`ima 检索异常，按无资料作答：${e.message}`);
  }
  if (ima.excerpts.length) {
    systemPrompt += `\n\n---\n# 内部资料正文片段（宋磊 ima 知识库，带原文件名）\n${ima.excerpts
      .map((x, i) => `## 片段 ${i + 1}｜来源：${x.title}\n${x.text}`)
      .join('\n\n')}\n- 这些是资料原文片段，可以当事实依据用：讲体系、做法、注意事项时优先照它的口径。\n- 数字仍以参数底稿为准：片段里出现的项目专属取值（某一项目的雪载、风载、板厚、装柜张数等）不得当成通用值，也不得据此推算新数字；底稿没有的数就说“这个得按项目算”。\n- 片段与底稿冲突时按底稿，并补一句“具体按项目图纸和当地规范复核”。\n- 回答里不要写文件名、客户名、项目名，不要引用价格、合同条款。`;
  } else if (ima.docs.length) {
    systemPrompt += `\n\n---\n# 内部资料命中（宋磊 ima 知识库的文件名，只给了标题）\n${ima.docs
      .map((t) => `- ${t}`)
      .join('\n')}\n- 这些只是文件标题，不等于你知道文件内容。只用来判断这一题该往哪个方向讲，具体参数仍以参数底稿为准。\n- 回答里绝对不要写出这些文件名、客户名、项目名，也不要推测文件里的价格或合同条款。`;
  }

  let answer = '';
  const failures = [];
  for (const provider of PROVIDERS) {
    for (const model of provider.models) {
      for (let i = 1; i <= ATTEMPTS; i += 1) {
        try {
          answer = await askModel(provider, model);
          break;
        } catch (e) {
          // 网络层错误（fetch failed / 超时）没有 status，也当作可重试
          const retryable = e.retryable !== false && (e.retryable || !/HTTP \d{3}/.test(e.message || ''));
          const last = i === ATTEMPTS || !retryable;
          console.log(`模型 ${model} 第 ${i} 次失败：${e.message}${last ? '' : '，稍后重试'}`);
          if (last) {
            failures.push(`${e.message}`);
            break;
          }
          await sleep(BACKOFF_MS[i - 1] || 8000);
        }
      }
      if (answer) break;
    }
    if (answer) break;
  }
  if (!answer) throw new Error(failures.join(' | ') || '所有模型均无返回');

  const body = answer.length > 2200 ? answer.slice(0, 2200) + '…' : answer;
  // 只有真的拿到正文片段才标出处；只有文件名时宁可不写，避免暗示内容有出处
  const refLine = ima.excerpts.length
    ? '\n\n<sub>参考资料：宋磊的 ima 知识库原文片段（按主题检索）。</sub>'
    : '';
  await postComment(body + refLine + footer);
} catch (err) {
  console.error('生成失败：', err.message);
  const reason = String(err.message || '').replace(/\s+/g, ' ').slice(0, 1200);
  const endpoints = PROVIDERS.map((p) => `${p.name}:${p.base}`).join(' ');
  // 对外只显示一句人话，技术细节藏在 HTML 注释里（页面上不渲染，排查时看原始内容即可）
  try {
    await postComment(
      [
        '问题已经收到，AI 分身这会儿没接上模型，稍后会补一版完整回答。',
        '',
        `急的话直接邮件联系宋磊：${CONTACT}。`,
        '',
        `<!-- 调试信息（不对外显示）｜接口：${endpoints} ｜原因：${reason} -->`,
      ].join('\n'),
    );
  } catch (e) {
    console.error('兜底评论也失败了：', e.message);
  }
  process.exit(1);
}