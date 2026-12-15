import fs from 'node:fs';

// 默认走 GitHub Models（用 Actions 自带的 GITHUB_TOKEN，不用另外配 API Key）
// 想换成别家（OpenAI 兼容接口），在仓库 Settings → Secrets and variables → Actions 里加：
//   Secret  AI_API_KEY   你的 key
//   Variable AI_BASE_URL  例：https://api.openai.com/v1
//   Variable AI_MODEL     例：gpt-4o-mini
// 说明：GitHub Models 免费额度按 Copilot 计划分档，Azure OpenAI 系列在 Copilot Free 档不可用，
//       因此这里按顺序尝试多个模型，第一个成功的就用它。
const API_BASE = (process.env.AI_BASE_URL || 'https://models.github.ai/inference').replace(/\/+$/, '');
const API_KEY = process.env.AI_API_KEY || process.env.GITHUB_TOKEN;
const MODEL = process.env.AI_MODEL || 'openai/gpt-4.1-mini';
const FALLBACK_MODELS = ['deepseek/DeepSeek-R1-0528', 'xai/grok-3-mini'];
const GH_TOKEN = process.env.GITHUB_TOKEN;
const REPO = process.env.GITHUB_REPOSITORY;
const CONTACT = 'lei.song@quacent.com';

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
- 绝不编造数字、客户名、项目名、案例。不确定就说不知道。
- 不要输出 Markdown 标题（#），不要写"作为一个 AI"。`;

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

async function askModel(model) {
  const res = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${API_KEY}`,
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
    }),
    signal: AbortSignal.timeout(90000),
  });

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`${model} → HTTP ${res.status}: ${detail}`);
  }

  const data = await res.json();
  const answer = data?.choices?.[0]?.message?.content?.trim();
  if (!answer) throw new Error(`${model} → 返回内容为空: ${JSON.stringify(data).slice(0, 200)}`);
  console.log(`模型 ${model} 应答成功，长度 ${answer.length}`);
  return answer;
}

try {
  const models = [MODEL, ...FALLBACK_MODELS.filter((m) => m !== MODEL)];
  let answer = '';
  let lastErr = null;
  for (const m of models) {
    try {
      answer = await askModel(m);
      if (answer) break;
    } catch (e) {
      lastErr = e;
      console.log(`模型 ${m} 失败：${e.message}`);
    }
  }
  if (!answer) throw lastErr || new Error('所有模型均无返回');

  let body = answer.length > 2200 ? answer.slice(0, 2200) + '…' : answer;
  await postComment(body + footer);
} catch (err) {
  console.error('生成失败：', err.message);
  const reason = String(err.message || '').replace(/\s+/g, ' ').slice(0, 200);
  try {
    await postComment(
      `AI 分身这会儿没应答上来（生成失败）。\n\n技术原因：\`${reason}\`\n\n可以直接邮件联系宋磊：${CONTACT}`,
    );
  } catch (e) {
    console.error('兜底评论也失败了：', e.message);
  }
  process.exit(1);
}
