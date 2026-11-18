import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ActivityStore } from './state.js';
import { runtimePath } from './runtime.js';
import { Config, readPrefs } from './settings.js';
import { QuestionDesk } from './questions.js';
import { ApprovalDesk } from './approvals.js';
import { UsageLedger } from './usage.js';
import { ChatDesk } from './chat.js';
import { SessionHub } from './hub.js';

export { Config };
export const name = 'dsh-dynamic-island';
export const inject = ['agents'];

const rootsOf = ctx => { try { return typeof ctx.agents.roots === 'function' ? ctx.agents.roots() : ctx.agents.list(); } catch { return []; } };

export function attachActivity(ctx, store, publish) {
  const listeners = [];
  const on = (name, cb) => listeners.push(ctx.on(name, cb, { global: true }));
  on('session/event', (session, event) => { store.event(session.id,event); publish(); });
  on('agent/assistant-stream', ({ agent, frame }) => { store.stream(agent.session.id,frame); publish(); });
  on('agent/status', ({ agent, status }) => {
    if (status === 'running' && ['idle','completed','paused'].includes(store.entry(agent.session.id)?.state)) store.set(agent.session.id,'thinking',{started:Date.now(),ended:0});
    publish();
  });
  on('agent/error', ({ agent }) => { store.set(agent.session.id,'error',{ended:Date.now()}); publish(); });
  on('agent/disposed', ({ agent }) => {
    const e=store.sessions.get(agent.session.id);
    if(e && !['idle','completed','paused','error'].includes(e.state)) store.set(e.id,'paused',{ended:Date.now()});
    publish();
  });
  for(const agent of ctx.agents.list()) if(agent.status === 'running') store.set(agent.session.id,'thinking',{started:Date.now()});
  return () => listeners.forEach(dispose=>dispose());
}

/** Stop the running turn of one top-level task, exactly like Harness's own Stop button. */
export function stopSession(ctx, sessionId) {
  const agent = typeof sessionId === 'string' ? ctx.agents.get?.(sessionId) : undefined;
  if (!agent || !rootsOf(ctx).includes(agent) || typeof agent.cancel !== 'function') return false;
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  return true;
}

/** Context pressure from Harness's own token-meter projection, when the session is live. */
function contextFromProjection(ctx, sessionId) {
  try {
    const session = ctx.agents.get?.(sessionId)?.session;
    const view = session && ctx.get?.('sessionProjections')?.stateOf?.(session, 'contextPressure');
    return view && typeof view === 'object' ? view : null;
  } catch { return null; }
}

/** Snapshot sent to the island: top-level tasks only, plus sub-agents that need the user. */
export function islandSnapshot(ctx, store, known, desk, extra = {}) {
  const roots = rootsOf(ctx);
  for (const agent of roots) if (agent?.session?.id) known.add(agent.session.id);
  const focus = extra.hub?.sessionId;
  if (focus) known.add(focus);
  const data = store.snapshot(id => known.size === 0 || known.has(id), focus);
  const title = id => store.sessions.get(id)?.title ?? '';
  data.questions = desk ? desk.list(roots).map(q => ({ ...q, title: title(q.sessionId) })) : [];
  // 计划审阅（plan-review）只在 Harness 里显示全文；灵动岛只提示「有一份计划待审阅」。
  data.planReview = desk ? { count: desk.reviews().length } : null;
  data.approvals = extra.approvals ? extra.approvals.list().map(a => ({ ...a, title: title(a.sessionId) })) : [];
  data.stoppable = Boolean(data.sessionId && !['completed','paused','error','idle'].includes(data.state) && roots.some(a => a?.session?.id === data.sessionId));
  if (data.detail) {
    const view = contextFromProjection(ctx, data.sessionId);
    if (view?.contextWindow) data.detail.contextWindow = view.contextWindow;
    if (Number.isFinite(view?.projectedTokens) || Number.isFinite(view?.pressureTokens)) data.detail.contextTokens = view.projectedTokens ?? view.pressureTokens;
    if (extra.prefs && extra.prefs.details === false) data.detail.reply = '';
  }
  if (extra.usage) data.usage = extra.usage;
  // 继续对话的目标：当前显示的任务，或最近一个顶层任务（不会是子智能体）。
  const chat = extra.chat?.target(store, known, data.sessionId);
  data.chat = chat ? (extra.prefs?.details === false ? { ...chat, title: '', reply: '' } : chat) : null;
  // 顶部会话栏跟随面板真正显示的那个任务：保存的对话本轮没有数据时，内容会落到
  // 另一个任务上，这里把选择改成显示中的对话，避免「上面写 A、下面显示 B」。
  extra.hub?.follow?.(data.sessionId, store);
  if (extra.hub) data.hub = extra.hub.view();
  return data;
}

const wallets = list => (Array.isArray(list) ? list : []).filter(w => w && ['CNY','USD'].includes(w.currency) && typeof w.balance === 'string' && /^-?\d+(\.\d+)?$/.test(w.balance)).map(w => ({ currency: w.currency, balance: w.balance }));
let harnessVersion;
const clientInfo = () => {
  if (harnessVersion === undefined) { try { harnessVersion = createRequire(import.meta.url)('@deepseek-ai/dsh-deepseek-account/package.json').version; } catch { harnessVersion = '0.2.2-rc.1'; } }
  return { version: harnessVersion, locale: Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 };
};
/**
 * Account balance through Harness's own account service (the same call as 设置 › 账户).
 * Only for a signed-in DeepSeek account; the island never sees a token or API key.
 */
export async function readBalance(account, client = clientInfo()) {
  if (!account || typeof account.getBalance !== 'function') return null;
  const result = await account.getBalance(client);
  if (!result || result.status !== 'ready') return null;
  const main = wallets(result.value), bonus = wallets(result.bonusWallets);
  return main.length || bonus.length ? { wallets: main, bonus, at: Date.now() } : null;
}

export function apply(ctx, config = {}) {
  // This process is owned by the Desktop profile and never starts a background service.
  const read = key => typeof config[key]?.get === 'function' ? config[key].get() : config[key];
  if (!process.env.DSH_DESKTOP_NODE_EXECUTABLE && !process.execPath.includes('DeepSeek Harness') && !read('allowStandalone')) return;
  // This plugin draws its own settings page (设置 › 灵动岛), so Harness should not generate one.
  ctx.inject?.(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)); });
  // Optional: present when the user can sign in with a DeepSeek account.
  let account;
  ctx.inject?.(['deepseekAccount'], child => { child.effect(() => { account = child.deepseekAccount; return () => { if (account === child.deepseekAccount) account = undefined; }; }); });
  ctx.effect(() => {
    let child, last = '', stopped = false, pending, prefs = readPrefs(config);
    const store = new ActivityStore(), known = new Set();
    const env={...process.env}; delete env.ELECTRON_RUN_AS_NODE;
    const dataDir = read('dataDir') || join(env.DSH_HOME || join(homedir(),'.dsh'),'dsh-dynamic-island');
    const desk = new QuestionDesk(ctx, () => publish(), (...args) => hub.log('ask', ...args));
    desk.enabled = prefs.questions;
    const offDesk = desk.attach();
    const approvals = new ApprovalDesk(ctx, () => publish());
    approvals.enabled = prefs.approvals;
    const offApprovals = approvals.attach();
    const chat = new ChatDesk(ctx);
    chat.enabled = prefs.chat;
    // 用量账本：实时事件 + 历史会话补算（通过 Harness 的 sessionQuery，读一次即缓存）。
    const ledger = new UsageLedger({ file: join(dataDir, 'usage.json') }).load();
    const offLedger = ctx.on('session/event', (session, event) => ledger.ingest(session?.id, event), { global: true });
    let usage, usageAt = 0, usageVersion = -1;
    const usageNow = () => {
      if (ledger.version !== usageVersion || Date.now() - usageAt > 60000) { usage = ledger.panel(); usageAt = Date.now(); usageVersion = ledger.version; }
      return usage;
    };
    const backfillAbort = new AbortController();
    const backfill = () => { const query = ctx.get?.('sessionQuery'); ledger.backfill(query, { signal: backfillAbort.signal }).then(n => { if (n) publish(); }, () => {}); };
    const backfillFirst = setTimeout(backfill, 8000); backfillFirst.unref?.();
    const backfillTimer = setInterval(backfill, 30 * 60000); backfillTimer.unref?.();
    const message = value => { if (!stopped && child?.connected) child.send(value, () => {}); };
    const send = () => {
      pending = undefined;
      if (stopped || !child?.connected) return;
      const data=islandSnapshot(ctx,store,known,desk,{approvals,chat,prefs,hub,usage:usageNow()}), encoded=JSON.stringify(data);
      if(encoded===last)return;
      last=encoded;
      child.send({type:'activity',data}, error=>{ if(error) last=''; });
    };
    const publish = () => { if(!pending) pending=setTimeout(send,80); };
    const detach=attachActivity(ctx,store,publish);
    // 工作区与会话中枢：只在收到灵动岛请求时读取，之后每 20 秒跟随一次运行状态。
    const hub = new SessionHub(ctx, {
      dataDir, prefs,
      publish: () => publish(),
      seed: (id, meta) => {
        known.add(id);
        const entry = store.entry(id);
        if (entry && !entry.title && meta?.title) entry.title = meta.title;
      }
    });
    hub.refresh(true);
    // 工作区注册表可能比插件晚一点就绪，启动后 4 秒补一次，避免顶部会话栏空等 20 秒。
    const hubBoot = setTimeout(() => hub.refresh(true).then(() => publish()), 4000); hubBoot.unref?.();
    const hubTimer = setInterval(() => hub.refresh().then(() => publish()), 20000); hubTimer.unref?.();
    // 灵动岛隐藏时，把「显示灵动岛」写回插件配置，让设置页开关与岛的状态保持一致。
    const setEnabledConfig = async enabled => {
      const editor = ctx.get?.('configEditor');
      if (!editor?.configuration || typeof editor.edit !== 'function') { hub.log('config sync unavailable'); return; }
      try {
        const rows = editor.configuration();
        const row = rows.find(r => r.entry?.options?.id === 'dsh-dynamic-island' || r.entry?.options?.name === 'dsh-dynamic-island' || r.entry?.id === 'dsh-dynamic-island');
        if (!row) { hub.log('config sync entry not found', rows.length); return; }
        await editor.edit(row.entry, current => ({ ...current, enabled }));
        hub.log('config sync', enabled);
      } catch (error) { hub.log('config sync failed', String(error?.message ?? error)); }
    };
    // Settings edited in Harness arrive as volatile updates; forward them without restarting the window.
    let balanceAt = 0, balanceBusy = false;
    const refreshBalance = async (force = false) => {
      // 被动刷新（展开面板、定时）尊重「显示账户余额」；统计视图主动请求时（force）总是取一次。
      if (!force && !prefs.balance) return;
      if (balanceBusy || (!force && Date.now() - balanceAt < 60000)) return;
      balanceBusy = true;
      try { const data = await readBalance(account); balanceAt = Date.now(); hub.log('balance', data ? 'ok' : `null account=${Boolean(account)}`); message({ type: 'balance', data }); }
      catch { balanceAt = Date.now(); hub.log('balance failed'); }
      finally { balanceBusy = false; }
    };
    const offSettings = ctx.on?.('loader/volatile-update', () => {
      const next = readPrefs(config);
      if (next.enabled && !prefs.enabled) message({ type: 'show' });
      const balanceChanged = next.balance !== prefs.balance;
      prefs = next; hub.prefs = next; desk.enabled = prefs.questions; approvals.enabled = prefs.approvals; chat.enabled = prefs.chat; message({ type: 'prefs', data: prefs }); publish();
      if (balanceChanged) refreshBalance(next.balance);
    });
    try {
      child=spawn(runtimePath(env),[fileURLToPath(new URL('../desktop/main.cjs',import.meta.url)),`--island-data=${dataDir}`],{
        env, windowsHide:true, stdio:['ignore','ignore','pipe','ipc']
      });
      child.stderr.on('data',()=>{});
      child.on('error',error=>ctx.logger.warn(`灵动岛启动失败：${error.message}`));
      child.on('message',msg=>{
        if(msg?.type==='ready'){ last=''; message({ type: 'prefs', data: prefs }); send(); setTimeout(() => refreshBalance(prefs.balance), 3000).unref?.(); }
        if(msg?.type==='panel-open'){ refreshBalance(); hub.refresh(true).then(() => publish()); }
        if(msg?.type==='hidden') setEnabledConfig(false);
        if(msg?.type==='balance') refreshBalance(true);
        // 工作区 / 会话：列表按需刷新，选中即成为灵动岛当前对话。
        if(msg?.type==='hub') hub.refresh(true).then(() => publish());
        if(msg?.type==='hub/workspace' && typeof msg.id==='string') hub.selectWorkspace(msg.id).catch(error => message({ type: 'hub-error', reason: error?.message ?? '切换工作区失败' }));
        if(msg?.type==='hub/select' && typeof msg.id==='string') hub.focus(msg.id).then(result => { if(!result.ok) message({ type: 'hub-error', reason: result.reason }); }).catch(error => message({ type: 'hub-error', reason: error?.message ?? '切换会话失败' }));
        if(msg?.type==='hub/new') hub.create().then(result => { if(!result.ok) message({ type: 'hub-error', reason: result.reason }); }).catch(error => message({ type: 'hub-error', reason: error?.message ?? '新建会话失败' }));
        if(msg?.type==='answer' && typeof msg.callId==='string'){ const result = desk.answer(msg.callId, msg.answers, rootsOf(ctx)); message({ type: 'answer-result', callId: msg.callId, ...result }); publish(); }
        if(msg?.type==='stop' && stopSession(ctx, msg.sessionId)) publish();
        if(msg?.type==='approve' && typeof msg.id==='string'){ const result = approvals.decide(msg.id, msg.outcome); message({ type: 'approval-result', id: msg.id, ...result }); publish(); }
        if(msg?.type==='chat' && typeof msg.id==='string'){ chat.send(msg.sessionId, msg.text, msg.mode).then(result => { message({ type: 'chat-result', id: msg.id, ...result }); publish(); }); }
        if(msg?.type==='stats'){ message({ type: 'stats', data: ledger.stats(['today','7d','30d'].includes(msg.range) ? msg.range : '7d') }); if (!ledger.sessions.size) backfill(); }
      });
      child.on('exit',code=>{ if(!stopped && code)ctx.logger.warn(`灵动岛窗口已退出 (${code})，重新启用插件可恢复。`); });
    } catch(error) { ctx.logger.warn(error.message); }
    const timer=setInterval(publish,1000); timer.unref();
    const balanceTimer=setInterval(() => refreshBalance(prefs.balance), 10 * 60000); balanceTimer.unref();
    return () => { stopped=true; detach(); offDesk?.(); offApprovals?.(); offLedger?.(); backfillAbort.abort(); clearTimeout(backfillFirst); clearInterval(backfillTimer); ledger.save(); offSettings?.(); clearInterval(timer); clearInterval(balanceTimer); clearInterval(hubTimer); clearTimeout(hubBoot); clearTimeout(pending); if(child?.connected)child.send({type:'shutdown'}); setTimeout(()=>{if(child?.exitCode===null)child.kill();},1500).unref(); };
  });
}
