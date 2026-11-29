'use strict';

/**
 * 轮数续命：当会话接近上游轮数上限时，自动重置上下文起点。
 *
 * 背景：部分上游（如 api.xingchiapi.com）按「请求里携带的对话轮数」计数，
 * 到 100 轮直接返回 session_turn_limit_exceeded。它不看会话 id，也不支持
 * previous_response_id 续接，所以唯一有效的办法是少发旧消息。
 *
 * 重置后历史一条不删，界面照旧显示，只是 buildHistory 会从 contextStartAt 截断。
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
   * 到达阈值时怎么做：
   *  - 'compact'（默认）先让模型把旧消息总结成摘要，模型记得住要点，只是丢细节
   *  - 'truncate' 直接截断，最省 token 但模型完全失忆
   * 压缩失败会自动退回截断，不会卡住对话。
   */
  strategy: 'compact',
  /** 静默模式：触发时不弹提示，只在日志里留痕。 */
  silent: false,
};

/** 配置文件路径：插件私有目录，卸载插件时自动清除。 */
const CONFIG_PATH = 'data://config.json';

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
    if (typeof saved.silent === 'boolean') config.silent = saved.silent;
  } catch (e) {
    // 首次运行没有文件，属正常情况；写入失败时才需要报错
  }
}

async function saveConfig() {
  await hostCall('host.fs.write', { path: CONFIG_PATH, content: JSON.stringify(config) });
}

let lastSessionId = null;
let lastResetAt = 0;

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
    const res = await hostCall('host.chat.listSessions', { limit: 10 });
    for (const s of (res.sessions || [])) {
      if (s && s.id && await sessionReadable(s.id)) {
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
 * 只统计 contextStartAt 之后的消息 —— 已被重置截断的旧消息不该再占额度。
 */
async function tallyReplies(sessionId, afterTs) {
  let total = 0;
  let before = null;
  const pageSize = 100;
  // 防止 before 不前进导致死循环：重复拿到同一页时直接退出
  let lastBefore = null;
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
      // 摘要消息不是真实问答轮次，不计入
      if (m.role === 'assistant' && !m.isContextSummary) total++;
    }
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

async function sessionInfo(sessionId) {
  const res = await hostCall('host.chat.getSession', { sessionId });
  return res.session || {};
}

// ---- 核心：检查并在需要时重置 ----

async function guard(sessionId, force) {
  const session = await sessionInfo(sessionId);
  const startAt = session.contextStartAt || 0;

  // 不归本插件管的会话直接跳过：force（使用者主动点重置）除外。
  // 与自动路径保持同一套判据（模型名），避免两个入口标准不一致。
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

  // 只统计重置之后的消息：用 after 参数让宿主侧过滤，比全量拉回来再筛省事
  const turns = await tallyReplies(sessionId, startAt);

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
      contextStartAt: startAt,
    };
  }

  // 优先压缩：先摘要再续聊，模型能记住要点；失败则退回纯截断
  let action = 'reset';
  let summaryOk = false;
  if (config.strategy === 'compact') {
    try {
      const c = await hostCall('host.chat.compactSessionContext', { sessionId });
      summaryOk = !!(c && c.compacted);
      if (summaryOk) action = 'compact';
    } catch (e) {
      // 运行中压缩会被拒（SESSION_BUSY），此时不重置，等下一轮再试，
      // 否则会在没有摘要的情况下直接截断，等于白白丢了记忆。
      const msg = String((e && e.message) || e);
      if (msg.indexOf('SESSION_BUSY') >= 0) {
        return { ok: true, action: 'deferred', sessionId, turns, limit: config.limit, threshold };
      }
    }
  }

  const res = await hostCall('host.chat.resetSessionContext', { sessionId });
  lastResetAt = Date.now();
  await hostCall('host.log', {
    level: 'info',
    message: `[turn-relay] 会话 ${sessionId} ${action === 'compact' ? '已压缩并重置' : '已截断'}（${turns} 轮，上限 ${config.limit}）`,
  });
  // 静默模式下只在日志里留痕，不打断用户当前输入
  if (!config.silent) {
    await hostCall('host.tip', {
      text: action === 'compact'
        ? `轮数续命：已在 ${turns} 轮时总结旧对话并继续，历史保留`
        : `轮数续命：已在 ${turns} 轮时重置上下文，历史保留`,
    });
  }

  return {
    ok: true,
    action,
    summarized: summaryOk,
    sessionId,
    turns,
    limit: config.limit,
    threshold,
    contextStartAt: res.contextStartAt,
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
    let turns, allTurns;
    try {
      turns = await tallyReplies(sessionId, info.contextStartAt || 0);
      allTurns = await tallyReplies(sessionId, 0);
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
      contextStartAt: info.contextStartAt || 0,
      willResetAt: Math.max(1, config.limit - config.margin),
    };
  },

  'tools.relayAdvance': async (args) => {
    const sessionId = await resolveSessionId(args.sessionId);
    if (!sessionId) {
      return { error: '没有可读的会话。请先打开一个会话，或确认它属于当前工作区。' };
    }
    return guard(sessionId, true);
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
        contextStartAt: info.contextStartAt || 0,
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
    return guard(sessionId, args.force === true);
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
  'hooks.relayTrim': async (payload) => {
    try {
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

      const trimmed = cutHead(list, turns - Math.floor(threshold / 2));
      if (trimmed.length === list.length) return {};

      const next = Object.assign({}, req);
      if (messages) next.messages = trimmed;
      else next.input = trimmed;

      lastRelay = {
        at: Date.now(),
        sessionHint: model,
        from: turns,
        to: tallyAssistant(trimmed),
      };

      await hostCall('host.log', {
        level: 'info',
        message: `[turn-relay] ${model} 请求轮数 ${turns} → ${lastRelay.to}（阈值 ${threshold}）`,
      }).catch(() => {});

      if (!config.silent) {
        await hostCall('host.tip', {
          text: `轮数续命：本轮 ${turns} 轮，已自动精简到 ${lastRelay.to} 轮以继续`,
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
    if (m && m.role === 'assistant') n++;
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

const ALL_HANDLERS = Object.assign({}, handlers, hookHandlers);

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
const configReady = loadConfig().catch(() => {});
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
