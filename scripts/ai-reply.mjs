import fs from 'node:fs';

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

// ---------- ima 知识库检索（只取文件名，不取正文） ----------
const IMA_STOP = new Set([
  'the', 'and', 'for', 'with', 'how', 'what', 'please', 'about', 'your', 'our',
  'this', 'that', 'can', 'does', 'need', 'test', 'debug',
]);

function imaKeywords(text) {
  const raw = String(text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .split(/[^0-9A-Za-z\u4e00-\u9fa5]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && !IMA_STOP.has(s.toLowerCase()));
  const out = [];
  for (const w of raw) {
    if (!out.some((x) => x.toLowerCase() === w.toLowerCase())) out.push(w);
    if (out.length >= 4) break;
  }
  return out;
}

async function imaSearchOne(query) {
  const res = await fetch('https://ima.qq.com/openapi/wiki/v1/search_knowledge', {
    method: 'POST',
    headers: {
      'ima-openapi-clientid': IMA_CID,
      'ima-openapi-apikey': IMA_KEY,
      'ima-openapi-ctx': 'ai-twin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ knowledge_base_id: IMA_KB, query, cursor: '' }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data?.code !== 0) throw new Error(`code ${data?.code} ${data?.msg || ''}`);
  return data?.data?.info_list || [];
}

async function fetchImaTitles(text) {
  if (!IMA_CID || !IMA_KEY) {
    console.log('未配置 ima（IMA_CLIENT_ID / IMA_API_KEY），跳过资料检索');
    return [];
  }
  const kws = imaKeywords(text);
  if (!kws.length) return [];
  const seen = new Map();
  for (const kw of kws) {
    try {
      for (const it of await imaSearchOne(kw)) {
        const title = String(it.title || '').trim();
        if (!title || it.media_type === 99) continue; // 99 = 文件夹
        if (!seen.has(it.media_id)) seen.set(it.media_id, title);
      }
    } catch (e) {
      console.log(`ima 检索「${kw}」失败：${e.message}`);
    }
    if (seen.size >= 8) break;
  }
  const titles = [...seen.values()].slice(0, 8);
  console.log(`ima 检索关键词：${kws.join(' / ')}；命中 ${titles.length} 条`);
  return titles;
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
  // 先查 ima 知识库，把命中资料的主题带进上下文，再让模型作答
  let imaTitles = [];
  try {
    imaTitles = await fetchImaTitles(imaText);
  } catch (e) {
    console.log(`ima 检索异常，按无资料作答：${e.message}`);
  }
  if (imaTitles.length) {
    systemPrompt += `\n\n---\n# 内部资料命中（宋磊 ima 知识库的文件名，只给了标题）\n${imaTitles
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
  const refLine = imaTitles.length ? '\n\n<sub>参考资料：宋磊的 ima 知识库内部资料（按标题检索）。</sub>' : '';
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
