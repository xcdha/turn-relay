'use strict';

/**
 * 轮数续命：当会话接近上游轮数上限时，自动重置上下文起点。
 *
 * 背景：部分上游按「请求里携带的对话轮数」计数，到上限直接返回错误。
 * 它不看会话 id，也不支持 previous_response_id 续接，所以唯一有效的办法是少发旧消息。
 *
 * 窗口前移后历史一条不删，界面照旧显示；插件在发请求前按窗口裁剪载荷。
 */

const readline = require('readline');

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

/** 默认上限：实测该上游第 100 轮返回 session_turn_limit_exceeded，99 轮可过。 */
const DEFAULT_LIMIT = 100;
/** 提前量：留 10 轮余量，既不会卡边界又不浪费额度。 */
const DEFAULT_MARGIN = 10;

const config = {
  limit: DEFAULT_LIMIT,
  margin: DEFAULT_MARGIN,
  auto: true,
  /**
   * 只管这些供应商（按 providerId 前缀或完整 id 匹配，逗号分隔）。
   * 为空表示不限制。默认为空，装上后不会影响任何现有会话；
   * 必须先在配置页填上那个上游的 id，自动重置才会对它生效。
   */
  providerFilter: '',
  /**
   * 到达阈值时怎么做（两种都由插件自身完成，不依赖宿主上下文接口）：
   *  - 'compact'（默认）生成一段摘要放在最前面，再用摘要之后的消息继续
   *  - 'truncate' 直接丢掉最早那一段，不生成摘要
   * 摘要生成失败会自动退回截断，不会卡住对话。
   */
  strategy: 'compact',
  /**
   * 摘要由谁生成：
   *  - 'local'（默认）插件按规则拼要点，不额外耗 token
   *  - 'model' 让当前会话的模型写一段摘要，质量更好但多一次调用
   */
  summarySource: 'local',
  /** 静默模式：触发时不弹提示，只在日志里留痕。 */
  silent: false,
};

/** 配置文件路径：插件私有目录，卸载插件时自动清除。 */
const CONFIG_PATH = 'data://config.json';
/** 各会话的窗口状态：cutoff 时间戳、摘要文本、生成方式。 */
const WINDOW_PATH = 'data://window.json';

const windows = Object.create(null);

async function loadWindows() {
  try {
    const res = await hostCall('host.fs.read', { path: WINDOW_PATH });
    const raw = res && res.content;
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [id, entry] of Object.entries(saved)) {
      if (!entry || typeof entry !== 'object') continue;
      windows[id] = {
        cutoffAt: Number(entry.cutoffAt) || 0,
        summary: typeof entry.summary === 'string' ? entry.summary : '',
        source: entry.source === 'model' ? 'model' : 'local',
        at: Number(entry.at) || 0,
      };
    }
  } catch (e) {
    // 首次运行没有文件，属正常情况
  }
}

async function saveWindows() {
  const ids = Object.keys(windows).filter((id) => windows[id] && windows[id].at);
  ids.sort((a, b) => (windows[b].at || 0) - (windows[a].at || 0));
  const trimmed = {};
  for (const id of ids.slice(0, 200)) trimmed[id] = windows[id];
  await hostCall('host.fs.write', { path: WINDOW_PATH, content: JSON.stringify(trimmed) });
}

/**
 * 从磁盘读取配置。
 *
 * 插件进程重启后内存里的 config 会回到默认值，不读回来等于用户白配；
 * 这里只覆盖存在的字段，旧版本配置文件少字段也能正常加载。
 */
async function loadConfig() {
  try {
    const res = await hostCall('host.fs.read', { path: CONFIG_PATH });
    const raw = res && res.content;
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (Number.isFinite(saved.limit) && saved.limit >= 2) config.limit = Math.floor(saved.limit);
    if (Number.isFinite(saved.margin) && saved.margin >= 0) config.margin = Math.floor(saved.margin);
    if (typeof saved.auto === 'boolean') config.auto = saved.auto;
    if (typeof saved.providerFilter === 'string') config.providerFilter = saved.providerFilter;
    if (saved.strategy === 'compact' || saved.strategy === 'truncate') config.strategy = saved.strategy;
    if (saved.summarySource === 'local' || saved.summarySource === 'model') config.summarySource = saved.summarySource;
    if (typeof saved.silent === 'boolean') config.silent = saved.silent;
  } catch (e) {
    // 首次运行没有文件，属正常情况；写入失败时才需要报错
  }
}

async function saveConfig() {
  await hostCall('host.fs.write', { path: CONFIG_PATH, content: JSON.stringify(config) });
}

let lastSessionId = null;
let lastScope = '';
let lastCutAt = 0;

// ---- 宿主调用通道 ----

let hostSeq = 0;
const hostPending = new Map();

function hostCall(method, params) {
  const id = 'host-' + (++hostSeq);
  return new Promise((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
    // 宿主不响应时不要永久挂着，避免后续逻辑卡死
    setTimeout(() => {
      if (hostPending.has(id)) {
        hostPending.delete(id);
        reject(new Error('host call timeout: ' + method));
      }
    }, 15000);
  });
}

function handleHostResponse(msg) {
  const pending = hostPending.get(msg.id);
  if (!pending) return;
  hostPending.delete(msg.id);
  if (msg.error) pending.reject(new Error(msg.error.message || 'host error'));
  else pending.resolve(msg.result);
}

// ---- 轮数计算 ----

/**
 * 这个会话是否归本插件管。
 *
 * 留空 = 什么都不管（默认），避免装上就默默改别人会话；
 * 填了就只对匹配的供应商生效，其他供应商完全无感。
 *
 * 会话上的 providerId 可能为空（创建时未免绑），此时用当前默认供应商兜底。
 */
function isManaged(session, providerNames, fallbackProvider) {
  const filter = (config.providerFilter || '').trim();
  if (!filter) return false;
  const targets = filter.split(',').map((s) => s.trim()).filter(Boolean);
  if (targets.length === 0) return false;

  const candidates = [];
  const sessionProviderId = String(session.providerId || '');
  if (sessionProviderId) {
    candidates.push({ id: sessionProviderId, name: String(providerNames[sessionProviderId] || '') });
  }
  // 会话没绑定供应商时，实际用的是默认供应商
  if (!sessionProviderId && fallbackProvider) {
    candidates.push({ id: fallbackProvider.id || '', name: fallbackProvider.name || '' });
  }
  const model = String(session.model || '');

  return targets.some((t) => {
    if (model && model === t) return true;
    return candidates.some((c) =>
      (c.id && (c.id === t || c.id.startsWith(t))) ||
      (c.name && c.name.toLowerCase().includes(t.toLowerCase()))
    );
  });
}

/** 当前会话实际使用的供应商：优先会话绑定的，其次全局默认。 */
async function resolveEffectiveProvider(session, providers) {
  const id = String(session.providerId || '');
  if (id) {
    return providers.find((p) => p.id === id) || { id, name: '' };
  }
  return providers.find((p) => p.isDefault) || null;
}

/** 取供应商 id → 名称映射，用于按名称匹配（使用者更可能记得名字而不是内部 id）。 */
async function loadProviderNames() {
  try {
    const res = await hostCall('host.model.listProviders', {});
    const map = {};
    for (const p of (res.providers || [])) {
      if (p && p.id) map[p.id] = p.name || '';
    }
    return map;
  } catch (e) {
    return {};
  }
}

/**
 * 取完整供应商列表（带 id/name/defaultModel），供诊断页展示。
 * 与 loadProviderNames 分开：那个只取名称、失败静默；这个要把错误暴露给使用者。
 */
async function loadProviderList() {
  try {
    const res = await hostCall('host.model.listProviders', {});
    return { list: res.providers || [], error: null };
  } catch (e) {
    // 权限未声明、插件未启用等都会走到这里；把原因带出去，别静默当成「没有供应商」
    return { list: [], error: String((e && e.message) || e) };
  }
}

/**
 * 找出「最可能是当前会话所用」的会话 id。
 *
 * 配置页是插件详情里打开的独立页面，`aicode.context()` 不含 sessionId，
 * 所以回退到 hook 记录的最近会话；都没有才报错。
 */
/**
 * 探一下会话是否真的可读。
 *
 * 宿主只允许访问「当前工作区」内的会话，跨工作区会抛 SESSION_FORBIDDEN。
 * hook 记录的 lastSessionId 可能属于之前的工作区，直接沿用会让整个插件看起来「读不到记录」，
 * 所以用一次极小的读取做校验，失败就换下一个候选。
 */
async function sessionReadable(sessionId) {
  try {
    await hostCall('host.chat.listMessages', { sessionId, limit: 1 });
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 选出一个可用的会话：显式指定 → hook 记录 → 当前工作区最近会话。
 * 每个候选都要实际验证可读，避免跨工作区导致的假性「没有会话」。
 */
async function resolveSessionId(explicit) {
  if (explicit) return (await sessionReadable(explicit)) ? explicit : null;

  if (lastSessionId) {
    if (await sessionReadable(lastSessionId)) return lastSessionId;
    // 记录属于别的工作区，作废后继续往下找
    lastSessionId = null;
  }

  try {
    const res = await hostCall('host.chat.listSessions', { limit: 20 });
    const sessions = (res.sessions || []).filter((s) => s && s.id);
    // 按 updatedAt 降序，避免总拿列表第一个（通常是最旧的那个）
    sessions.sort((a, b) => (Number(b.updatedAt) || Number(b.createdAt) || 0) - (Number(a.updatedAt) || Number(a.createdAt) || 0));
    for (const s of sessions) {
      if (await sessionReadable(s.id)) {
        lastSessionId = s.id;
        return lastSessionId;
      }
    }
  } catch (e) {
    // 工作区不可用等情况，交给调用方提示
  }
  return null;
}/**
 * 统计发往模型的轮数。
 *
 * 按 assistant 消息数算：上游报错文案是「已回复 N 轮」，实际也是按助手回复数计数的。
 * 只统计窗口起点之后的消息 —— 已在窗口之外的旧消息不该再占额度。
 */

/**
 * 这条 assistant 消息是否只是工具循环的中间产物。
 * 判定：内容为空（或只有空白）——这类行只承载 toolCalls，用户看不到也不是一轮回复。
 * 如果内容非空，即使同时带工具调用，也是一次真实回复，照常计入。
 */
function isToolOnlyReply(m) {
  const text = String((m && m.content) || '').trim();
  return text.length === 0;
}

async function tallyReplies(sessionId, afterTs) {
  let total = 0;
  let before = null;
  const pageSize = 100;
  // 防止 before 不前进导致死循环：重复拿到同一页时直接退出
  let lastBefore = null;
  // 宿主对 before 的边界语义可能是 < 也可能包含，分页时会把同一时间戳的消息重读一遍，
  // 用 id 去重避免把重复读到的条数也算进去
  const counted = new Set();
  let countedFallback = 0;
  for (let page = 0; page < 100; page++) {
    const params = { sessionId, limit: pageSize };
    if (afterTs && afterTs > 0) params.after = afterTs;
    if (before !== null) params.before = before;
    let res;
    try {
      res = await hostCall('host.chat.listMessages', params);
    } catch (e) {
      // 第一页就失败说明确实读不到（跨工作区/会话不存在），把原因抛给上层
      if (total === 0 && page === 0) throw e;
      break;
    }
    const messages = res.messages || [];
    if (messages.length === 0) break;
    for (const m of messages) {
      // 只数真正回复用户的助手消息。
      // 工具循环里每次调用都会存一条 role=assistant 的空内容行（只带 toolCalls），
      // 它们不是对话轮次，一并排除，否则一次提问会被放大成几十条。
      if (m.role !== 'assistant') continue;
      if (m.isContextSummary || m.isCompacted || m.isCompactionMarker || m.isContextExcluded) continue;
      if (isToolOnlyReply(m)) continue;
      if (m.id) {
        if (counted.has(m.id)) continue;
        counted.add(m.id);
        total++;
      } else {
        countedFallback++;
      }
    }
    if (!total && countedFallback) total = countedFallback;
    // 字段名是 timestamp（不是 createdAt）；宿主返回按时间正序，取最早一条做下一页边界
    const oldest = messages[0];
    if (!oldest || !oldest.timestamp) break;
    if (oldest.timestamp === lastBefore) break;
    lastBefore = oldest.timestamp;
    before = oldest.timestamp;
    if (!res.hasMore) break;
  }
  return total;
}


/**
 * 统计一条会话的消息构成，用于对齐界面与插件的计数差异。
 * 只读，不修改任何状态。
 */
async function tallyDetail(sessionId, afterTs) {
  const seen = new Set();
  const out = {
    assistant: 0, assistantEmpty: 0, assistantWithTools: 0, assistantWithReasoning: 0,
    user: 0, tool: 0, system: 0, other: 0,
    skipped: { compacted: 0, summary: 0, marker: 0, excluded: 0 },
    samples: [],
  };
  let before;
  for (let page = 0; page < 100; page++) {
    const params = { sessionId, limit: 100 };
    if (afterTs && afterTs > 0) params.after = afterTs;
    if (before !== undefined) params.before = before;
    let res;
    try {
      res = await hostCall('host.chat.listMessages', params);
    } catch (e) {
      if (page === 0) throw e;
      break;
    }
    const batch = res.messages || [];
    if (!batch.length) break;
    for (const m of batch) {
      if (!m) continue;
      if (m.id) { if (seen.has(m.id)) continue; seen.add(m.id); }
      if (m.isCompacted) { out.skipped.compacted++; continue; }
      if (m.isContextSummary) { out.skipped.summary++; continue; }
      if (m.isCompactionMarker) { out.skipped.marker++; continue; }
      if (m.isContextExcluded) { out.skipped.excluded++; continue; }
      const role = String(m.role || '');
      const text = String(m.content || '');
      if (role === 'assistant') {
        out.assistant++;
        if (!text.trim()) out.assistantEmpty++;
        if (Array.isArray(m.toolCalls) && m.toolCalls.length) out.assistantWithTools++;
        if (m.reasoning) out.assistantWithReasoning++;
        if (out.samples.length < 5) {
          out.samples.push({ role, len: text.length, tools: (m.toolCalls || []).length, head: text.slice(0, 40) });
        }
      } else if (role === 'user') out.user++;
      else if (role === 'tool') out.tool++;
      else if (role === 'system') out.system++;
      else out.other++;
    }
    const oldest = Number(batch[0] && batch[0].timestamp);
    if (!Number.isFinite(oldest) || (before !== undefined && oldest >= before)) break;
    before = oldest;
    if (!res.hasMore) break;
  }
  return out;
}

async function tallyUserAsks(sessionId, afterTs) {
  const seen = new Set();
  let total = 0;
  let before;
  for (let page = 0; page < 100; page++) {
    const params = { sessionId, limit: 100 };
    if (afterTs && afterTs > 0) params.after = afterTs;
    if (before !== undefined) params.before = before;
    let res;
    try {
      res = await hostCall('host.chat.listMessages', params);
    } catch (e) {
      if (page === 0) throw e;
      break;
    }
    const batch = res.messages || [];
    if (!batch.length) break;
    for (const m of batch) {
      if (m.role !== 'user' || m.isError) continue;
      if (m.isCompacted || m.isCompactionMarker || m.isContextExcluded) continue;
      if (m.id) { if (seen.has(m.id)) continue; seen.add(m.id); total++; }
      else total++;
    }
    const oldest = Number(batch[0] && batch[0].timestamp);
    if (!Number.isFinite(oldest) || (before !== undefined && oldest >= before)) break;
    before = oldest;
    if (!res.hasMore) break;
  }
  return total;
}


/**
 * 宿主能力模式。
 *
 * Nox 系宿主在 getSession 里返回 contextStartAt，并提供
 * resetSessionContext / compactSessionContext 两个方法，
 * 可以直接让宿主管理上下文起点；AiCode 与 Guru 没有这些能力，
 * 只能由插件在 agent.http.before 里裁剪请求体。
 *
 * 结果按进程缓存：一次探测后不再每轮查询。
 */
let hostMode = null; // null=未探测 | 'native'=Nox 系 | 'window'=插件侧裁剪

function detectHostMode(session) {
  if (!session || typeof session !== 'object') return 'window';
  return typeof session.contextStartAt === 'number' ? 'native' : 'window';
}

async function resolveHostMode(sessionId) {
  if (hostMode) return hostMode;
  try {
    const session = await sessionInfo(sessionId);
    hostMode = detectHostMode(session);
  } catch (e) {
    hostMode = 'window';
  }
  return hostMode;
}

async function sessionInfo(sessionId) {
  const res = await hostCall('host.chat.getSession', { sessionId });
  return res.session || {};
}

/** 读一个会话的全部消息，按时间正序。 */
async function readAllMessages(sessionId) {
  const collected = [];
  const seen = new Set();
  let before;
  for (let page = 0; page < 20; page++) {
    const params = { sessionId, limit: 200 };
    if (before !== undefined) params.before = before;
    const res = await hostCall('host.chat.listMessages', params);
    const batch = (res.messages || []).filter((m) => m && m.id && !seen.has(m.id));
    for (const m of batch) seen.add(m.id);
    collected.push(...batch);
    if (!res.hasMore) break;
    const oldest = Number((res.messages || [])[0] && res.messages[0].timestamp);
    if (!batch.length || !Number.isFinite(oldest) || (before !== undefined && oldest >= before)) break;
    before = oldest;
  }
  return collected.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
}

const clip = (value, n) => {
  const text = String(value == null ? '' : value);
  return text.length <= n ? text : text.slice(0, n) + '…';
};

/**
 * 插件侧摘要：按规则抽取要点，不调模型、不耗 token。
 * 首条用户消息当作原任务，之后每条用户消息当补充要求，助手消息只取结尾结论。
 */
function localSummary(messages, budget) {
  const users = messages.filter((m) => m.role === 'user' && !m.isError);
  const assistants = messages.filter((m) => m.role === 'assistant' && !m.isContextSummary && !isToolOnlyReply(m));
  const tools = messages.filter((m) => m.role === 'tool');
  const textOf = (m) => String((m && m.content) || '').trim().replace(/\s+/g, ' ');

  const parts = ['【此前对话摘要】'];

  // 1. 最初任务：完整保一段，后续阶段的约束靠它
  if (users[0]) {
    const head = clip(textOf(users[0]), Math.floor(budget * 0.2));
    if (head) parts.push('## 最初任务\n' + head);
  }

  // 2. 用户提过的全部要求：按时间顺序，单条短一点但一条不漏，
  //    这是最容易丢的部分——漏掉一条约束后续就会跑偏
  const asks = users.slice(1);
  if (asks.length) {
    const askBudget = Math.floor(budget * 0.45);
    const perAsk = Math.max(100, Math.min(2000, Math.floor(askBudget / asks.length)));
    const lines = asks.map((m, i) => (i + 1) + '. ' + clip(textOf(m), perAsk));
    parts.push('## 历次要求（共 ' + asks.length + ' 条）\n' + lines.join('\n'));
  }

  // 3. 工具调用的落点：只留改过文件的痕迹，让后续知道动过什么
  const touched = [];
  for (const m of messages) {
    const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
    for (const c of calls) {
      const name = String((c && (c.name || (c.function && c.function.name))) || '');
      if (!/write|edit|patch|create|delete|move|rename/i.test(name)) continue;
      const raw = c.arguments || (c.function && c.function.arguments) || '';
      let args = raw;
      if (typeof raw === 'string') { try { args = JSON.parse(raw); } catch (e) { args = null; } }
      const path = args && (args.path || args.file_path || args.filePath || args.target || args.destination);
      if (path && touched.indexOf(String(path)) < 0) touched.push(String(path));
    }
  }
  if (touched.length) {
    parts.push('## 改过的文件（' + touched.length + '）\n' + touched.slice(0, 60).map((p) => '- ' + p).join('\n'));
  }

  // 4. 最近的段落：连续取，保持语义连贯（不是取头取尾）
  const recentCount = Math.min(assistants.length, 20);
  if (recentCount) {
    const replyBudget = Math.floor(budget * 0.3);
    const perReply = Math.max(150, Math.min(2500, Math.floor(replyBudget / recentCount)));
    const tail = assistants.slice(-recentCount).map((m) => clip(textOf(m), perReply));
    parts.push('## 最近进展（共 ' + assistants.length + ' 轮回复）\n' + tail.map((t) => '- ' + t).join('\n'));
  }

  // 5. 工具失败点：避免重蹈覆辙
  const failed = tools.filter((m) => m.isError || m.error).slice(-10);
  if (failed.length) {
    parts.push('## 失败过的操作\n' + failed.map((m) => '- ' + clip(textOf(m) || String(m.error || ''), 300)).join('\n'));
  }

  parts.push('（以上为前情提要，本地完整历史仍在，继续当前任务即可。）');
  return clip(parts.join('\n\n'), budget);
}

/**
 * 让当前会话的模型自己写摘要：发一条指令，等回复，取回文本。
 * 失败或超时返回 null，上层退回本地摘要。
 */
async function modelSummary(sessionId, budget) {
  const before = await readAllMessages(sessionId);
  const baseline = before.length;
  const instruction = '请把以上对话压缩成要点：保留用户的核心目标、关键约束、已完成与待办的步骤。' +
    '只输出要点列表，不要寒暄，不超过 600 字。这是一次单独的摘要请求，不执行任何工具。';
  try {
    const sent = await hostCall('host.chat.sendMessage', { sessionId, text: instruction });
    if (!sent || !sent.accepted) return null;
  } catch (e) {
    return null;
  }
  // 等模型把这一轮写完，最多等 90 秒
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let run;
    try {
      run = (await hostCall('host.chat.getRunState', { sessionId })).run;
    } catch (e) {
      return null;
    }
    if (run && run.running) continue;
    const after = await readAllMessages(sessionId).catch(() => []);
    const replies = after.slice(baseline).filter((m) => m.role === 'assistant' && !m.isContextError);
    const text = replies.length ? String(replies[replies.length - 1].content || '').trim() : '';
    return text ? clip(text, budget) : null;
  }
  return null;
}

/**
 * 推进一个会话的窗口：写 cutoff 与摘要。
 * 全程在插件侧完成，不调用任何宿主上下文接口。
 */
/**
 * Nox 系宿主的处理路径：直接调用宿主上下文能力。
 * 与插件侧窗口方案的区别是摘要由宿主模型生成，起点由宿主维护。
 */
async function nativeAdvance(sessionId, session, turns, threshold) {
  let action = 'truncate';
  let summaryOk = false;

  if (config.strategy === 'compact') {
    try {
      const c = await hostCall('host.chat.compactSessionContext', { sessionId });
      summaryOk = !!(c && c.compacted);
      if (summaryOk) action = 'compact';
    } catch (e) {
      const msg = String((e && e.message) || e);
      // 运行中压缩会被宿主拒绝，等这一轮结束再试，避免无摘要直接截断
      if (msg.indexOf('SESSION_BUSY') >= 0) {
        return { ok: true, action: 'deferred', sessionId, turns, limit: config.limit, threshold };
      }
    }
  }

  let contextStartAt = Number(session.contextStartAt) || 0;
  if (action === 'compact') {
    contextStartAt = Number((await sessionInfo(sessionId)).contextStartAt) || 0;
  } else {
    const res = await hostCall('host.chat.resetSessionContext', { sessionId });
    contextStartAt = Number(res && res.contextStartAt) || 0;
    action = 'reset';
  }

  await hostCall('host.log', {
    level: 'info',
    message: `[turn-relay] 会话 ${sessionId} ${action === 'compact' ? '已压缩上下文（宿主）' : '已重置上下文（宿主）'}（${turns} 轮，上限 ${config.limit}）`,
  }).catch(() => {});

  if (!config.silent) {
    await hostCall('host.tip', {
      text: action === 'compact'
        ? `轮数续命：已在 ${turns} 轮时总结旧对话并继续，历史保留`
        : `轮数续命：已在 ${turns} 轮时重置上下文，历史保留`,
    }).catch(() => {});
  }

  return {
    ok: true,
    action,
    summarized: summaryOk,
    mode: 'native',
    sessionId,
    turns,
    limit: config.limit,
    threshold,
    contextStartAt,
  };
}

async function advanceWindow(sessionId, force) {
  const session = await sessionInfo(sessionId);

  // 不归本插件管的会话直接跳过：force（使用者主动点刷新）除外。
  if (!force && !relayMatch(session.model || '')) {
    return {
      ok: true,
      action: 'skipped',
      sessionId,
      reason: config.providerFilter
        ? '该会话的模型不在生效范围'
        : '未配置生效模型（插件默认不干涉任何会话）',
      providerId: session.providerId || null,
      model: session.model || null,
    };
  }

  // Nox 系宿主自带上下文起点，直接用它；否则用插件侧记录的窗口
  const mode = await resolveHostMode(sessionId);
  const nativeStart = Number(session.contextStartAt) || 0;
  const current = windows[sessionId] || null;
  const cutoff = mode === 'native' ? nativeStart : (current ? current.cutoffAt : 0);
  const turns = await tallyReplies(sessionId, cutoff);
  const threshold = Math.max(1, config.limit - config.margin);
  const needReset = force || (config.auto && turns >= threshold);

  if (!needReset) {
    return {
      ok: true,
      action: 'none',
      sessionId,
      turns,
      limit: config.limit,
      threshold,
      cutoffAt: cutoff,
    };
  }

  // 原生模式：交给宿主处理，插件不做摘要也不裁剪请求体
  if (mode === 'native') {
    return nativeAdvance(sessionId, session, turns, threshold);
  }

  // 摘要后继续：先尝试生成摘要，失败则回落为截断
  let action = 'truncate';
  let summary = '';
  let summarySource = 'none';
  if (config.strategy === 'compact') {
    const messages = await readAllMessages(sessionId).catch(() => []);
    const budget = Math.min(28000, Math.max(8000, Math.floor(threshold * 280)));
    if (messages.length) {
      if (config.summarySource === 'model') {
        const made = await modelSummary(sessionId, budget).catch(() => null);
        if (made) {
          summary = made;
          summarySource = 'model';
        }
      }
      if (!summary) {
        summary = localSummary(messages, budget);
        summarySource = 'local';
      }
      if (summary) action = 'compact';
    }
  }

  // 模型摘要会追加一轮对话，窗口必须落在这一轮之后，否则下轮又把摘要自身算进轮数
  const latest = await readAllMessages(sessionId).catch(() => []);
  const last = latest.length ? latest[latest.length - 1] : null;
  const cutoffAt = Math.max(Date.now(), Number((last && last.timestamp) || 0) + 1);

  windows[sessionId] = { cutoffAt, summary, source: summarySource === 'model' ? 'model' : 'local', at: Date.now() };
  await saveWindows();

  await hostCall('host.log', {
    level: 'info',
    message: `[turn-relay] 会话 ${sessionId} ${action === 'compact' ? '已生成摘要并前移窗口（' + summarySource + '）' : '已截断历史'}（${turns} 轮，上限 ${config.limit}）`,
  }).catch(() => {});

  if (!config.silent) {
    await hostCall('host.tip', {
      text: action === 'compact'
        ? `轮数续命：已在 ${turns} 轮时生成摘要并继续，历史保留`
        : `轮数续命：已在 ${turns} 轮时截断历史，本地记录保留`,
    }).catch(() => {});
  }

  return {
    ok: true,
    action,
    summarized: action === 'compact',
    summarySource,
    sessionId,
    turns,
    limit: config.limit,
    threshold,
    cutoffAt,
  };
}

// ---- 工具实现 ----

const handlers = {
  'tools.relayInspect': async (args) => {
    const sessionId = await resolveSessionId(args.sessionId);
    if (!sessionId) {
      return {
        error: '没有可读的会话。若刚切换过工作区，请先在该工作区里打开一个会话再试。',
        reason: 'NO_SESSION',
      };
    }
    const info = await sessionInfo(sessionId);
    let turns, allTurns, userTurns = 0, detail = null;
    try {
      turns = await tallyReplies(sessionId, (windows[sessionId] || {}).cutoffAt || 0);
      allTurns = await tallyReplies(sessionId, 0);
      // 用户消息条数：和聊天界面的「N 轮」口径对齐，便于对照
      userTurns = await tallyUserAsks(sessionId, (windows[sessionId] || {}).cutoffAt || 0);
      detail = await tallyDetail(sessionId, (windows[sessionId] || {}).cutoffAt || 0);
    } catch (e) {
      const msg = String((e && e.message) || e);
      const crossWorkspace = msg.indexOf('SESSION_FORBIDDEN') >= 0;
      return {
        error: crossWorkspace
          ? '该会话属于其他工作区，插件只能读取当前工作区的会话。请在当前工作区里继续对话，或切回它所属的工作区。'
          : '读取聊天记录失败：' + msg,
        reason: crossWorkspace ? 'SESSION_FORBIDDEN' : 'READ_FAILED',
        sessionId,
      };
    }
    return {
      sessionId,
      turns,
      turnsFromStart: allTurns,
      userTurns,
      detail,
      mode: await resolveHostMode(sessionId),
      limit: config.limit,
      margin: config.margin,
      threshold: Math.max(1, config.limit - config.margin),
      autoReset: config.auto,
      strategy: config.strategy,
      silent: config.silent,
      providerFilter: config.providerFilter,
      providerId: info.providerId || null,
      model: info.model || null,
      // 现在按模型名匹配（http.before 里只有 model），与旧的按供应商判断分开
      managedByGuard: relayMatch(info.model || ''),
      lastRelay,
      cutoffAt: (windows[sessionId] || {}).cutoffAt || 0,
      windowSummary: (windows[sessionId] || {}).summary || '',
      summarySource: config.summarySource,
      willResetAt: Math.max(1, config.limit - config.margin),
    };
  },

  'tools.relayAdvance': async (args) => {
    const sessionId = await resolveSessionId(args.sessionId);
    if (!sessionId) {
      return { error: '没有可读的会话。请先打开一个会话，或确认它属于当前工作区。' };
    }
    return advanceWindow(sessionId, true);
  },

  /**
   * 诊断：列出当前会话的供应商三要素（id / 显示名 / 模型）与全部可用供应商。
   * 匹配不上时，使用者能一眼看出该填什么。
   */
  'ui.diagnose': async (args) => {
    const sessionId = await resolveSessionId(args.sessionId);
    const loaded = await loadProviderList();
    const providers = loaded.list;

    // 逐个取模型清单：defaultModel 常常为空（模型都配在 models 里），
    // 只靠它会让所有供应商都显示「未设置模型」而无法勾选。
    const enriched = [];
    for (const p of providers) {
      let models = [];
      try {
        const res = await hostCall('host.model.listModels', { providerId: p.id });
        models = (res.models || []).map((m) => m.id || m.model || '').filter(Boolean);
      } catch (e) {
        // 取不到就只靠 selectedModel / defaultModel 了
      }
      enriched.push({
        id: p.id,
        name: p.name,
        defaultModel: p.defaultModel || null,
        selectedModel: p.selectedModel || null,
        models,
        isDefault: !!p.isDefault,
        isPlugin: !!p.isPlugin,
      });
    }

    const result = {
      providerFilter: config.providerFilter,
      providerError: loaded.error,
      hasSession: !!sessionId,
      sessionId: sessionId || null,
      providers: enriched,
    };
    if (sessionId) {
      let info = null;
      try {
        info = await sessionInfo(sessionId);
      } catch (e) {
        result.sessionError = String((e && e.message) || e);
      }
      if (info) {
      const names = await loadProviderNames();
      const providerId = info.providerId || '';
      result.session = {
        providerId: providerId || null,
        providerName: names[providerId] || null,
        model: info.model || null,
        cutoffAt: (windows[sessionId] || {}).cutoffAt || 0,
        managed: isManaged(info, names, await resolveEffectiveProvider(info, providers)),
      };
      }
    }
    return result;
  },

  // 页面配置页读写
  'ui.getConfig': async () => ({ config }),
  'ui.setConfig': async (args) => {
    const limit = Number(args.limit);
    const margin = Number(args.margin);
    if (Number.isFinite(limit) && limit >= 2) config.limit = Math.floor(limit);
    if (Number.isFinite(margin) && margin >= 0) config.margin = Math.floor(margin);
    if (typeof args.auto === 'boolean') config.auto = args.auto;
    if (typeof args.providerFilter === 'string') config.providerFilter = args.providerFilter;
    if (args.strategy === 'compact' || args.strategy === 'truncate') config.strategy = args.strategy;
    if (args.summarySource === 'local' || args.summarySource === 'model') config.summarySource = args.summarySource;
    if (typeof args.silent === 'boolean') config.silent = args.silent;
    try {
      await saveConfig();
    } catch (e) {
      return { ok: false, error: '保存失败：' + String((e && e.message) || e), config };
    }
    return { ok: true, config };
  },
  'ui.check': async (args) => {
    const sessionId = args.sessionId || lastSessionId;
    if (!sessionId) return { error: '没有已知会话' };
    return advanceWindow(sessionId, args.force === true);
  },
};

// ---- 生命周期：hook 里记下当前会话 ----

const hookHandlers = {
  /**
   * 在请求真正发出前裁剪历史，把轮数压回上限以内。
   *
   * 走 agent.http.before 而不是 agent.run.started，原因有两个：
   * 1. 宿主里 run.started 的 dispatch 根本没有调用点，注册了也永远不会触发；
   *    而 http.before 由 OkHttp 拦截器真实调用。
   * 2. 这里能直接看到即将发出的 body，数出来的轮数就是上游看到的口径，
   *    比回头查数据库更准，也不会碰上「会话正在运行」的竞态。
   *
   * 只裁消息，不改模型、不改其他字段；任何异常都返回空对象（不改请求）。
   */
  'hooks.payloadWindow': async (payload) => {
    try {
      // 原生模式由宿主维护起点，插件不需要裁剪请求体
      if (hostMode === 'native') return {};
      const body = payload && payload.body;
      if (!body || typeof body !== 'string') return {};
      // 非 JSON body（图片上传等）不处理
      if (!body.trimStart().startsWith('{')) return {};

      const req = JSON.parse(body);
      const model = String(req.model || '');
      if (!relayMatch(model)) return {};

      const messages = Array.isArray(req.messages) ? req.messages : null;
      const input = Array.isArray(req.input) ? req.input : null;
      const list = messages || input;
      // 找不到消息数组（不是对话请求）就放过
      if (!list) return {};

      const turns = tallyAssistant(list);
      const threshold = Math.max(1, config.limit - config.margin);
      if (turns < threshold) return {};

      const next = Object.assign({}, req);
      const assign = (arr) => { if (messages) next.messages = arr; else next.input = arr; };

      // 摘要后继续：摘要覆盖全部历史，后面尽量多接原文，再把总轮数压到上限以内
      const win = windowFor(model, payload);
      let summaryInjected = false;
      if (config.strategy === 'compact' && win && win.summary) {
        const head = { role: 'system', content: win.summary };
        // 留有提前量时，目标轮数不贴近上限，避免下一轮立刻再触发
        const targetTurns = Math.max(1, Math.floor(threshold * 0.9));
        const kept = cutHead(list, targetTurns);
        const merged = kept.length && kept[0] && kept[0].role === 'system' ? kept : [head, ...kept];
        assign(merged);
        summaryInjected = true;
        lastRelay = { at: Date.now(), sessionHint: model, from: turns, to: tallyAssistant(merged), mode: 'compact' };
      } else {
        const trimmed = cutHead(list, turns - Math.floor(threshold / 2));
        if (trimmed.length === list.length) return {};
        assign(trimmed);
        lastRelay = { at: Date.now(), sessionHint: model, from: turns, to: tallyAssistant(trimmed), mode: 'truncate' };
      }

      await hostCall('host.log', {
        level: 'info',
        message: `[turn-relay] ${model} 请求轮数 ${turns} → ${lastRelay.to}（阈值 ${threshold}，${summaryInjected ? '带摘要' : '仅截断'}）`,
      }).catch(() => {});

      if (!config.silent) {
        await hostCall('host.tip', {
          text: summaryInjected
            ? `轮数续命：本次请求携带 ${turns} 条助手消息，已附摘要并精简到 ${lastRelay.to} 条`
            : `轮数续命：本次请求携带 ${turns} 条助手消息，已精简到 ${lastRelay.to} 条`,
        }).catch(() => {});
      }

      return { body: JSON.stringify(next) };
    } catch (e) {
      // 解析失败就原样放过：宁可不管，也不能把对话弄挂
      return {};
    }
  },
};

/** 最近一次真正的请求裁剪记录，供状态页展示。 */
let lastRelay = null;

/**
 * 从请求载荷里找出本次请求对应的会话，再取它的窗口。
 * payload 可能带 sessionId；不带时回退到最近活动会话，和状态页保持一致。
 */
function windowFor(model, payload) {
  const candidates = [];
  const direct = payload && (payload.sessionId || payload.session_id);
  if (typeof direct === 'string' && direct) candidates.push(direct);
  if (lastSessionId) candidates.push(lastSessionId);
  for (const id of candidates) {
    if (windows[id]) return windows[id];
  }
  return null;
}

/**
 * 按模型名判断这个请求是否归本插件管。
 *
 * http.before 的 payload 里没有 sessionId，拿不到供应商，所以只能按 body 里的 model 匹配。
 * 配置项 providerFilter 填的如果是供应商名，这里匹配不到，需要填模型名。
 */
function relayMatch(model) {
  const filter = (config.providerFilter || '').trim();
  if (!filter) return false;
  if (!model) return false;
  const targets = filter.split(',').map((s) => s.trim()).filter(Boolean);
  return targets.some((t) => {
    const lower = t.toLowerCase();
    return model === t || model.toLowerCase().includes(lower) || model.startsWith(t);
  });
}

/**
 * 数「助手已回复的轮数」。
 *
 * 上游报错文案是「已回复 N 轮」，实测也是按 assistant 条目计数；
 * Responses 格式的 assistant 消息 role 是 assistant，content 为 output_text。
 */
function tallyAssistant(list) {
  let n = 0;
  for (const m of list) {
    if (!m || m.role !== 'assistant') continue;
    if (m.isContextSummary || m.isCompacted || m.isCompactionMarker || m.isContextExcluded) continue;
    if (isToolOnlyReply(m)) continue;
    n++;
  }
  return n;
}

/**
 * 从最早开始删消息，直到目标轮数。
 *
 * 删完要保证开头不是 assistant（否则模型看到的第一条是它自己的话，容易错乱），
 * 也不能把 tool 结果与它的调用拆散，所以统一从列表头部整段丢弃。
 */
function cutHead(list, targetTurns) {
  let out = list.slice();
  let guard = 0;
  while (tallyAssistant(out) > targetTurns && guard++ < list.length) {
    out.shift();
  }
  // 去掉开头孤立的消息，让对话从 user 开始
  while (out.length > 0) {
    const role = out[0] && out[0].role;
    if (role === 'user') break;
    out.shift();
  }
  return out;
}

const ALL_HANDLERS = Object.assign({}, handlers, hookHandlers, {
  /**
   * 记下当前活跃会话。
   *
   * agent.http.before 的 payload 里只有 url/method/headers/body，没有 sessionId，
   * 所以窗口归属必须靠运行事件提供；不接这两个钩子插件只能猜第一个可读会话，
   * 表现为「总是同一个会话」。
   */
  'hooks.runStarted': async (payload) => {
    try {
      const id = payload && payload.sessionId;
      if (typeof id === 'string' && id) {
        lastSessionId = id;
        lastScope = String(payload.scope || '');
      }
    } catch (e) { /* 不阻断运行 */ }
    return {};
  },

  'hooks.runFinished': async (payload) => {
    try {
      const id = payload && payload.sessionId;
      if (typeof id === 'string' && id) lastSessionId = id;
    } catch (e) { /* 不阻断运行 */ }
    return {};
  },
});

// ---- JSON-RPC 分发 ----

const CALL_METHODS = ['tool.invoke', 'hook.invoke', 'ui.invoke'];

function handleHostRequest(id, method, params) {
  params = params || {};
  if (CALL_METHODS.indexOf(method) < 0) {
    return send({ jsonrpc: '2.0', id, error: { code: 'METHOD_UNKNOWN', message: method } });
  }
  const handler = ALL_HANDLERS[params.handler];
  if (typeof handler !== 'function') {
    return send({ jsonrpc: '2.0', id, error: { code: 'HANDLER_NOT_FOUND', message: params.handler } });
  }
  Promise.resolve(configReady)
    .then(() => handler(params.args || {}))
    .then((result) => send({ jsonrpc: '2.0', id, result: result === undefined ? null : result }))
    .catch((error) => send({
      jsonrpc: '2.0', id,
      error: { code: 'PLUGIN_ERROR', message: String((error && error.message) || error) },
    }));
}

// 未捕获异常绝不能让进程退出：宿主把 stdout 关闭当成插件死亡
process.on('uncaughtException', (e) => {
  try {
    send({ jsonrpc: '2.0', id: 'crash-' + Date.now(),
      error: { code: 'PLUGIN_UNCAUGHT', message: String((e && e.stack) || e) } });
  } catch (x) { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  try {
    send({ jsonrpc: '2.0', id: 'reject-' + Date.now(),
      error: { code: 'PLUGIN_UNHANDLED', message: String((reason && reason.message) || reason) } });
  } catch (x) { /* ignore */ }
});

const rl = readline.createInterface({ input: process.stdin });
/** 配置加载的前置 Promise：任何请求都先等它完成，避免读到默认值。 */
const configReady = loadConfig().then(loadWindows).catch(() => {});
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  try {
    if (msg.method && msg.id !== undefined) {
      handleHostRequest(msg.id, msg.method, msg.params || {});
    } else if (msg.id !== undefined) {
      handleHostResponse(msg);
    }
  } catch (e) { /* 单条消息异常不影响后续 */ }
});
rl.on('close', () => process.exit(0));
