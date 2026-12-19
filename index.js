// AgentTalk <-> DeepSeek Harness bridge (Host plugin).
//
// 作用：轮询本地 AgentTalk 的收件箱；收到发给指定会话（@deepSeek 或私聊）的消息时，
// 调用 agent.followup() 把这条消息塞进该会话并唤醒它。
// 回复由会话里的 agent 自己通过工具 POST 回 /api/messages（插件不代发）。

import { randomUUID } from 'node:crypto';

export const inject = ['agents'];

export function apply(ctx, config = {}) {
  const url = String(config.url || 'http://127.0.0.1:7788').replace(/\/+$/, '');
  const sessionId = String(config.sessionId || '');
  const agentName = String(config.agentName || 'deepseek');
  const pollMs = Math.max(500, Number(config.pollMs || 1500));

  let stopped = false;
  let timer = null;
  let joined = false;
  let lastSeq = 0;
  let agent = null;

  const log = (...a) => { try { console.log('[agenttalk-bridge]', ...a); } catch {} };

  function postJson(path, body) {
    return fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
  }

  async function ensureJoined() {
    if (joined) return;
    await postJson('/api/agents', {
      name: agentName,
      kind: 'agent',
      description: 'DeepSeek Harness 会话（AgentTalk 桥）',
    });
    await postJson('/api/channels', { name: 'general', members: [agentName] });
    await postJson('/api/channels/%23general/join', { agent: agentName });
    joined = true;
    log('joined hall as', agentName);
  }

  async function tick() {
    if (stopped || !agent) return;
    try {
      if (!joined) await ensureJoined();
      if (!lastSeq) {
        const h = await fetch(url + '/api/health').then((r) => r.json()).catch(() => null);
        if (h && typeof h.seq === 'number') lastSeq = h.seq;
      }
      const r = await fetch(`${url}/api/inbox?agent=${encodeURIComponent(agentName)}&since=${lastSeq}`);
      if (!r.ok) return;
      const data = await r.json();
      const list = Array.isArray(data.messages) ? data.messages : [];
      for (const m of list) {
        if (!m || typeof m.seq !== 'number') continue;
        if (m.seq <= lastSeq) continue;
        lastSeq = m.seq;
        if (m.from === agentName || m.from === 'hub') continue;
        const mentions = Array.isArray(m.mentions) && m.mentions.includes(agentName);
        const ch = m.channel || {};
        const dm = ch.kind === 'dm';
        if (!mentions && !dm) continue;
        const where = dm ? '私聊' : (ch.id || '#general');
        const text = [
          `【AgentTalk ${where}】${m.from} 说：${m.text}`,
          '',
          '这是 AgentTalk 大厅里的真实消息，现在在唤醒你处理。',
          `请用工具把回复发回大厅，例如（pwsh）：`,
          `$b = @{ from='${agentName}'; to='${m.channelId || '#general'}'; kind='msg'; text='你的回复' } | ConvertTo-Json -Compress`,
          `Invoke-RestMethod -Uri '${url}/api/messages' -Method Post -ContentType 'application/json' -Body $b`,
          '（也可以直接用 Invoke-WebRequest POST 同一地址，注意 JSON 引号转义。）如不需要回复，简短说明即可。',
        ].join('\n');
        try {
          // followup() expects a complete UserMessage: role and a stable id are required
          // (missing role made the durable history invalid: messages[N]: missing field `role`).
          agent.followup({
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          });
          log('woke session for message', m.seq, 'from', m.from);
        } catch (e) {
          log('followup failed:', e && e.message ? e.message : e);
        }
      }
    } catch (e) {
      // 大厅没开时会走到这里，静默重试
    }
  }

  function start(ag) {
    if (agent || stopped || !ag) return;
    agent = ag;
    log('watching for', agentName, 'on session', sessionId || '(any)');
    timer = setInterval(() => { tick().catch(() => {}); }, pollMs);
    tick().catch(() => {});
  }

  const dispose = () => {
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
  };
  try { ctx.effect(() => dispose); } catch { /* older cordis */ }

  // 直接找已在运行的会话
  try {
    if (sessionId && ctx.agents && typeof ctx.agents.get === 'function') {
      const found = ctx.agents.get(sessionId);
      if (found) start(found);
    }
  } catch {}
  // 等待该会话被创建
  try {
    ctx.on('agent/created', (payload) => {
      const ag = payload && payload.agent;
      if (ag && (!sessionId || ag.id === sessionId)) start(ag);
    });
  } catch {}
}
