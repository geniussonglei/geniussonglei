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
const CONTACT = 'lei.song@quacent.com';
const ATTEMPTS = 3;
const BACKOFF_MS = [3000, 8000];
const GH_TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;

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

let persona = '';
try {
  persona = fs.readFileSync('persona.md', 'utf8');
} catch {
  console.log('找不到 persona.md');
  process.exit(1);
}

const systemPrompt = `${persona}

---
# 本次运行规则（优先级最高）
- 这是 GitHub issue 里的一次公开问答。只回答问题本身，不要复述人设。
- 用提问者的语言回答（中文问就中文答，英文问就英文答）。
- 正文控制在 300 字以内，先给结论。不要"首先/其次/综上所述"。
- 遇到硬边界问题（报价数字、交期承诺、合同条款、客户信息、法律税务结论、评价他人、政治宗教）：一句话说明不能代表本人回答，并给出 ${CONTACT}。
- 数字类参数只用 persona.md“参数底稿”里出现过的值；没有就说“这个得按项目算”，不要给估值或区间。
- 绝不编造数字、客户名、项目名、案例。不确定就说不知道。
- 不要输出 Markdown 标题（#），不要写"作为一个 AI"。不要输出思考过程。`;

const question = `【标题】${issue.title}\n\n【正文】\n${(issue.body || '').slice(0, 4000) || '（无正文）'}`;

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
  await postComment(body + footer);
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
