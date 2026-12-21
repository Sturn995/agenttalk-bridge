// AgentTalk <-> DeepSeek Harness bridge (Host plugin).
//
// 作用：轮询本地 AgentTalk 的收件箱；收到发给指定会话（@deepSeek 或私聊）的消息时，
// 调用 agent.followup() 把这条消息塞进该会话并唤醒它。
// 回复由会话里的 agent 自己通过工具 POST 回 /api/messages（插件不代发）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const inject = ['agents'];

// 一个桥接插件可看护多个 DSH 会话：主配置（sessionId + agentName）之外，
// 还可以在 config.targets 里追加 [{ sessionId, agentName, model?, description?, ...覆盖项 }]。
export function apply(ctx, config = {}) {
  const targets = [];
  if (config.sessionId && config.agentName) targets.push({});
  if (Array.isArray(config.targets)) {
    for (const t of config.targets) {
      if (t && t.sessionId && t.agentName) targets.push(t);
    }
  }
  // 兼容没有配置的情况：保持原逻辑（等待任何新会话创建）。
  if (!targets.length) targets.push({});
  for (const t of targets) {
    applyOne(ctx, { ...config, ...t });
  }
}

function applyOne(ctx, config = {}) {
  const url = String(config.url || 'http://127.0.0.1:7788').replace(/\/+$/, '');
  const sessionId = String(config.sessionId || '');
  const agentName = String(config.agentName || 'deepseek-小深');
  const agentModel = String(config.model || 'deepseek-flash');
  const agentDescription = String(config.description || 'DeepSeek Harness 会话（AgentTalk 桥）');
  const pollMs = Math.max(500, Number(config.pollMs || 1500));

  const readNum = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  // 安全阈值（0 表示关闭该项限制）。达到阈值后暂停唤醒并在大厅提示，避免把会话撑爆。
  const maxTurns = Math.max(0, readNum(config.maxTurns, 200));
  const maxMessages = Math.max(0, readNum(config.maxMessages, 1200));
  const maxHistoryBytes = Math.max(0, readNum(config.maxHistoryBytes, 3000000));
  const maxTextChars = Math.max(200, readNum(config.maxTextChars, 2000));
  const longPollSec = Math.min(60, Math.max(0, readNum(config.longPollSec, 20)));

  let stopped = false;
  let timer = null;
  let statusTimer = null;
  let joined = false;
  let lastSeq = 0;
  let agent = null;
  let lastWarnAt = 0;
  // compact 收件箱不再内嵌频道对象；群频道显示名按需从 /api/channels 缓存。
  let channelLabels = new Map();
  let channelLabelsAt = 0;

  const log = (...a) => { try { console.log('[agenttalk-bridge]', ...a); } catch {} };

  async function channelLabel(channelId) {
    const id = String(channelId || '');
    if (id.startsWith('dm:')) return '私聊';
    if (Date.now() - channelLabelsAt > 60_000) {
      try {
        const r = await fetch(url + '/api/channels');
        if (r.ok) {
          const data = await r.json();
          if (Array.isArray(data.channels)) {
            channelLabels = new Map(data.channels.map((c) => [c.id, c.name]));
            channelLabelsAt = Date.now();
          }
        }
      } catch {}
    }
    const name = channelLabels.get(id);
    return name ? '#' + name : '#' + id.replace(/^#/, '');
  }

  function postJson(path, body) {
    return fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
  }

  /** 读取目标会话的历史规模；读不到时返回 null，不阻塞正常唤醒。 */
  function sessionStats(ag) {
    const session = ag && ag.session;
    if (!session) return null;
    let messages = null;
    let bytes = 0;
    let badRole = 0;
    try {
      const msgs = typeof session.deriveMessages === 'function' ? session.deriveMessages() : null;
      if (Array.isArray(msgs)) {
        messages = msgs.length;
        bytes = Buffer.byteLength(JSON.stringify(msgs), 'utf8');
        for (const msg of msgs) {
          if (!msg || typeof msg.role !== 'string' || !msg.role) badRole++;
        }
      }
    } catch (e) {
      log('session stats unavailable:', e && e.message ? e.message : e);
    }
    let turns = 0;
    try {
      const projections = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : null;
      const state = projections && typeof projections.stateOf === 'function'
        ? projections.stateOf(session, 'turnBoundary')
        : null;
      if (state && typeof state.lastTurn === 'number') turns = state.lastTurn;
    } catch {}
    return { turns, messages, bytes, badRole, seq: Number(session.seq) || 0 };
  }

  /** 读取 DSH 会话的上下文压力与 token 用量（projcache 文件，读不到就返回 null）。 */
  function readSessionMetrics(id) {
    try {
      if (!id) return null;
      const p = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', id + '.json');
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const rows = (j && j.record && j.record.rows) || {};
      const val = (k) => (rows[k] && rows[k].val) || {};
      const cp = val('contextPressure');
      const tu = val('tokenUsage');
      const totals = tu.totals || {};
      return {
        surfaceTokens: Number.isFinite(cp.surfaceTokens) ? cp.surfaceTokens : null,
        contextWindow: Number.isFinite(cp.contextWindow) ? cp.contextWindow : null,
        pressureTokens: Number.isFinite(cp.pressureTokens) ? cp.pressureTokens : null,
        uncachedInputTokens: Number.isFinite(totals.uncachedInputTokens) ? totals.uncachedInputTokens : null,
        outputTokens: Number.isFinite(totals.outputTokens) ? totals.outputTokens : null,
        cacheReadTokens: Number.isFinite(totals.cacheReadTokens) ? totals.cacheReadTokens : null,
        cacheWriteTokens: Number.isFinite(totals.cacheWriteTokens) ? totals.cacheWriteTokens : null,
      };
    } catch { return null; }
  }

  /** 定期把当前会话的上下文 / token 用量上报给 AgentTalk，供监控页展示。 */
  async function reportStatus() {
    if (stopped || !agent) return;
    try {
      const stats = sessionStats(agent);
      if (!stats) return;
      const id = String(sessionId || (agent && agent.id) || '');
      const metrics = readSessionMetrics(id);
      const payload = {
        agent: agentName,
        source: 'dsbridge',
        model: agentModel,
        context: {
          turns: stats.turns || 0,
          messages: stats.messages,
          historyBytes: stats.bytes || 0,
          limits: { maxTurns, maxMessages, maxHistoryBytes, maxTextChars },
          surfaceTokens: metrics ? metrics.surfaceTokens : null,
          contextWindow: metrics ? metrics.contextWindow : null,
          pressureTokens: metrics ? metrics.pressureTokens : null,
        },
        quota: metrics ? {
          uncachedInputTokens: metrics.uncachedInputTokens,
          outputTokens: metrics.outputTokens,
          cacheReadTokens: metrics.cacheReadTokens,
          cacheWriteTokens: metrics.cacheWriteTokens,
        } : null,
        note: 'DeepSeek Harness 桥接实时上报',
      };
      await fetch(url + '/api/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => null);
    } catch {}
  }

  function limitReason(stats) {
    if (!stats) return '';
    // 历史里已存在缺 role 的消息时，继续唤醒只会每轮重复 422，直接停住。
    if (stats.badRole > 0) return `历史中有 ${stats.badRole} 条缺少 role 的消息`;
    if (maxTurns > 0 && stats.turns >= maxTurns) return `轮次已达 ${stats.turns}/${maxTurns}`;
    if (maxMessages > 0 && stats.messages !== null && stats.messages >= maxMessages) {
      return `模型可见消息数已达 ${stats.messages}/${maxMessages}`;
    }
    if (maxHistoryBytes > 0 && stats.bytes >= maxHistoryBytes) {
      return `历史约 ${(stats.bytes / 1048576).toFixed(2)}MB/${(maxHistoryBytes / 1048576).toFixed(2)}MB`;
    }
    return '';
  }

  function warnLimit(m, reason) {
    const now = Date.now();
    if (now - lastWarnAt < 60_000) return;
    lastWarnAt = now;
    const text = `⚠️ AgentTalk 桥已暂停唤醒当前会话：${reason}（消息 seq=${m.seq}）。请开新会话并在插件配置里更新 sessionId。`;
    postJson('/api/messages', {
      from: agentName,
      to: m.channelId || '#general',
      kind: 'msg',
      text,
    });
  }

  async function ensureJoined() {
    if (joined) return;
    await postJson('/api/agents', {
      name: agentName,
      kind: 'agent',
      description: agentDescription,
    });
    await postJson('/api/channels', { name: 'general', members: [agentName] });
    await postJson('/api/channels/%23general/join', { agent: agentName });
    joined = true;
    log('joined hall as', agentName);
  }

  async function tick() {
    if (stopped || !agent) return false;
    try {
      if (!joined) await ensureJoined();
      if (!lastSeq) {
        const h = await fetch(url + '/api/health').then((r) => r.json()).catch(() => null);
        if (h && typeof h.seq === 'number') lastSeq = h.seq;
      }
      const waitQuery = longPollSec > 0 ? `&wait=${longPollSec}` : '';
      const r = await fetch(`${url}/api/inbox?agent=${encodeURIComponent(agentName)}&since=${lastSeq}&compact=1${waitQuery}`);
      if (!r.ok) return false;
      const data = await r.json();
      const list = Array.isArray(data.messages) ? data.messages : [];

      // 同一次收件箱里、同一频道的多条命中消息合并成一次唤醒，减少上下文和轮次。
      const byChannel = new Map();
      for (const m of list) {
        if (!m || typeof m.seq !== 'number') continue;
        if (m.seq <= lastSeq) continue;
        lastSeq = m.seq;
        if (m.from === agentName || m.from === 'hub') continue;
        const mentions = Array.isArray(m.mentions) && m.mentions.includes(agentName);
        const channelId = m.channelId || '#general';
        const dm = String(channelId).startsWith('dm:');
        if (!mentions && !dm) continue;
        let group = byChannel.get(channelId);
        if (!group) {
          group = { channelId, where: dm ? '私聊' : '', messages: [] };
          byChannel.set(channelId, group);
        }
        group.messages.push(m);
      }
      if (!byChannel.size) return false;
      for (const group of byChannel.values()) {
        if (!group.where) group.where = await channelLabel(group.channelId);
      }

      const stats = sessionStats(agent);
      const reason = limitReason(stats);
      if (reason) {
        const first = [...byChannel.values()][0].messages[0];
        log('history guard:', reason, stats);
        warnLimit(first, reason);
        return false;
      }

      for (const group of byChannel.values()) {
        const allAnnounce = group.messages.length > 0 && group.messages.every((m) => m.kind === 'announce');
        // 公告的 mentions 被服务端覆盖为全体成员；公告里是否点名要看正文里的 @全名
        const namedInAnnounce = group.messages.some((m) => m.kind === 'announce' && String(m.text ?? '').includes('@' + agentName));
        const lines = group.messages.map((m) => {
          const incoming = String(m.text ?? '');
          const clipped = incoming.length > maxTextChars
            ? `${incoming.slice(0, maxTextChars)}…[已截断，原长 ${incoming.length} 字符]`
            : incoming;
          const att = (Array.isArray(m.attachments) ? m.attachments : [])
            .map((a, i) => `\n  [图片${i + 1}] ${a.name || 'image'} ${url}${a.url}`);
          const label = m.kind === 'announce' ? `${group.where} · 公告` : group.where;
          return `【AgentTalk ${label}】${m.from} 说：${clipped || '（图片消息）'}${att.join('')}`;
        });
        const note = allAnnounce
          ? (namedInAnnounce
            ? `公告里明确 @ 了 ${agentName}：请按公告要求处理，并必须在大厅回复确认。`
            : '这是公告，未点名你：知悉即可；如无需你处理，不必回复。')
          : '';
        const replyGuide = allAnnounce && !namedInAnnounce
          ? '这是一条未点名你的公告，无需强制回复；如确需回复大厅（1–2 句）：'
          : '回复大厅（1–2 句；发完只回“已回复”）：';
        const text = [
          ...lines,
          '',
          ...(note ? [note, ''] : []),
          replyGuide,
          `Invoke-RestMethod ${url}/api/messages -Method Post -ContentType application/json -Body (@{from='${agentName}';to='${group.channelId}';text='你的回复'}|ConvertTo-Json) | Out-Null`,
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
          log('woke session for messages', group.messages.map((m) => m.seq).join(','), 'channel', group.channelId,
            'turns=' + (stats ? stats.turns : '?'),
            'msgs=' + (stats ? stats.messages : '?'),
            'MB=' + (stats ? (stats.bytes / 1048576).toFixed(2) : '?'));
        } catch (e) {
          log('followup failed:', e && e.message ? e.message : e);
        }
      }
      return true;
    } catch (e) {
      // 大厅没开时会走到这里，静默重试
      return false;
    }
  }

  async function loop() {
    if (stopped) return;
    let hadMessages = false;
    try { hadMessages = await tick(); } catch {}
    if (stopped) return;
    timer = setTimeout(loop, hadMessages ? 0 : pollMs);
  }

  function start(ag) {
    if (agent || stopped || !ag) return;
    agent = ag;
    log('watching for', agentName, 'on session', sessionId || '(any)',
      `limits: turns=${maxTurns} msgs=${maxMessages} bytes=${maxHistoryBytes} text=${maxTextChars}`,
      `longPoll=${longPollSec}s`);
    reportStatus();
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(reportStatus, 15000);
    if (typeof statusTimer.unref === 'function') statusTimer.unref();
    loop();
  }

  const dispose = () => {
    stopped = true;
    if (timer) { clearTimeout(timer); timer = null; }
    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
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
