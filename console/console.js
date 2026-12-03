// Test console UI. Logic lives in mcp-client.js; this file only wires the page.
import { ACTIONS, ConsoleClient, HttpError, interpret } from './mcp-client.js';

const T = {
  en: {
    title: 'MCP Test Console',
    loginTitle: 'Sign in with your API key',
    loginHelp: 'Use the API key (mgw_key_…) you were given for this server. It stays in this browser tab only.',
    apiKey: 'API key',
    signIn: 'Sign in',
    signOut: 'Sign out',
    refresh: 'Refresh',
    badKey: 'This API key is not valid for this server.',
    tooMany: 'Too many attempts. Wait a minute and try again.',
    netError: 'Could not reach the gateway.',
    actions: 'Actions',
    btnTools: 'Tools',
    btnAppInfo: 'App info',
    btnTrips: 'List trips',
    btnFirstTrip: 'Show first trip',
    btnSample: 'Create a sample 3-day trip',
    btnUndo: 'Undo last change',
    writeNote: 'The two highlighted buttons change data in the app; the app screen updates at once.',
    advanced: 'Advanced: call any tool',
    toolName: 'Tool name',
    toolArgs: 'Arguments (JSON object)',
    call: 'Call tool',
    request: 'Request',
    response: 'Response',
    footer: 'This page uses the same MCP connection an AI agent uses (Streamable HTTP with your API key). Requests appear in the app as “Test console”.',
    connected: 'App connected',
    notConnected: 'App not connected',
    since: 'since',
    lastSeen: 'Last connected',
    never: 'The app has never connected.',
    offlineHint: 'Open FlexTrip on the iPhone and keep it on screen (Settings > AI agent connection must be on).',
    readOnlyHint: 'The app is in read-only mode. In FlexTrip, open Settings > AI agent connection and turn off read-only, then try again.',
    ok: 'OK',
    failed: 'Failed',
    readOnly: 'Read-only',
    offline: 'App offline',
    ms: 'ms',
    badJson: 'Arguments must be a JSON object.',
    unknownTool: 'The app does not expose a tool with this name.',
    running: 'Running…',
  },
  ko: {
    title: 'MCP 시험 콘솔',
    loginTitle: 'API 키로 로그인',
    loginHelp: '이 서버용으로 받은 API 키(mgw_key_…)를 넣으세요. 키는 이 브라우저 탭에만 남습니다.',
    apiKey: 'API 키',
    signIn: '로그인',
    signOut: '로그아웃',
    refresh: '새로 고침',
    badKey: '이 서버에 쓸 수 없는 API 키입니다.',
    tooMany: '시도가 너무 많습니다. 1분 뒤 다시 해 보세요.',
    netError: '게이트웨이에 연결할 수 없습니다.',
    actions: '동작',
    btnTools: '도구 목록',
    btnAppInfo: '앱 정보',
    btnTrips: '여행 목록',
    btnFirstTrip: '첫 여행 보기',
    btnSample: '3일짜리 시험 여행 만들기',
    btnUndo: '마지막 변경 되돌리기',
    writeNote: '강조된 두 버튼은 앱의 데이터를 바꿉니다. 앱 화면에도 바로 반영됩니다.',
    advanced: '고급: 도구 직접 호출',
    toolName: '도구 이름',
    toolArgs: '인자(JSON 객체)',
    call: '호출',
    request: '요청',
    response: '응답',
    footer: '이 페이지는 AI 에이전트와 같은 MCP 연결(API 키를 쓰는 Streamable HTTP)을 씁니다. 앱에는 “Test console”의 요청으로 보입니다.',
    connected: '앱 연결됨',
    notConnected: '앱 연결 안 됨',
    since: '연결 시각',
    lastSeen: '마지막 연결',
    never: '앱이 아직 한 번도 연결되지 않았습니다.',
    offlineHint: 'iPhone에서 FlexTrip을 열어 화면에 띄워 두세요(설정 > AI 에이전트 연결이 켜져 있어야 합니다).',
    readOnlyHint: '앱이 읽기 전용입니다. FlexTrip의 설정 > AI 에이전트 연결에서 읽기 전용을 끄고 다시 해 보세요.',
    ok: '성공',
    failed: '실패',
    readOnly: '읽기 전용',
    offline: '앱 미연결',
    ms: 'ms',
    badJson: '인자는 JSON 객체여야 합니다.',
    unknownTool: '앱이 노출하지 않은 도구 이름입니다.',
    running: '실행 중…',
  },
};

const $ = (id) => document.getElementById(id);
const slug = decodeURIComponent(location.pathname.replace(/^\/console\//, '').replace(/\/.*$/, ''));
const KEY_STORE = `mgw-console-key:${slug}`;
const LANG_STORE = 'mgw-console-lang';

const store = {
  get(k) {
    try {
      return sessionStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      if (v == null) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

let lang = store.get(LANG_STORE) === 'ko' ? 'ko' : 'en';
let client = null;
let statusTimer = null;
let lastResult = null;
const t = (k) => T[lang][k] ?? T.en[k] ?? k;

function applyLang() {
  document.documentElement.lang = lang;
  document.title = t('title');
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  $('lang').textContent = lang === 'en' ? '한국어' : 'English';
  if (lastResult) renderResult(lastResult);
  if (client) void refreshStatus();
}

function fmtTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString(lang === 'ko' ? 'ko-KR' : 'en-US');
  } catch {
    return iso;
  }
}

// ------------------------------------------------------------------ login
async function login(key) {
  const c = new ConsoleClient({ slug, key });
  const s = await c.status();
  client = c;
  store.set(KEY_STORE, key);
  $('login').hidden = true;
  $('app').hidden = false;
  $('server-name').textContent = s.server?.name ?? slug;
  renderStatus(s);
  clearInterval(statusTimer);
  statusTimer = setInterval(() => void refreshStatus(), 15_000);
}

function loginError(e) {
  if (e instanceof HttpError && e.status === 429) return t('tooMany');
  if (e instanceof HttpError && (e.status === 401 || e.status === 404 || e.status === 503)) return t('badKey');
  return t('netError');
}

async function logout() {
  clearInterval(statusTimer);
  const c = client;
  client = null;
  store.set(KEY_STORE, null);
  await c?.close();
  $('app').hidden = true;
  $('login').hidden = false;
  $('result-card').hidden = true;
  lastResult = null;
  $('key').value = '';
}

// ------------------------------------------------------------------ status
function renderStatus(s) {
  const app = s.app ?? {};
  $('status-dot').className = `dot ${app.connected ? 'on' : 'off'}`;
  $('status-text').textContent = app.connected ? t('connected') : t('notConnected');
  const parts = [];
  if (app.connected) {
    if (app.device) parts.push(app.device);
    if (app.connectedAt) parts.push(`${t('since')} ${fmtTime(app.connectedAt)}`);
  } else {
    parts.push(app.lastConnectedAt ? `${t('lastSeen')}: ${fmtTime(app.lastConnectedAt)}` : t('never'));
  }
  $('status-detail').textContent = parts.join(' · ');
  $('status-hint').hidden = !!app.connected;
}

async function refreshStatus() {
  if (!client) return;
  try {
    renderStatus(await client.status());
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) void logout();
  }
}

// ------------------------------------------------------------------ results
function renderResult(r) {
  lastResult = r;
  $('result-card').hidden = false;
  $('result-title').textContent = r.title;
  const last = r.steps[r.steps.length - 1];
  const failed = r.steps.map((s) => ({ s, i: interpret(s.response) })).find((x) => !x.i.ok);
  const info = r.error ? { kind: 'rpcError', ok: false, message: r.error } : (failed?.i ?? interpret(last?.response));
  const label = { ok: t('ok'), readOnly: t('readOnly'), offline: t('offline') }[info.kind] ?? t('failed');
  const pill = $('result-status');
  pill.textContent = info.code && info.kind !== 'readOnly' && info.kind !== 'offline' ? `${label} · ${info.code}` : label;
  pill.className = `pill ${info.ok ? 'ok' : 'bad'}`;
  $('result-time').textContent = r.steps.length ? `${r.steps.reduce((a, s) => a + s.ms, 0)} ${t('ms')}` : '';
  const hint = info.kind === 'readOnly' ? t('readOnlyHint') : info.kind === 'offline' ? t('offlineHint') : !info.ok ? info.message : '';
  $('result-hint').textContent = hint;
  $('result-hint').hidden = !hint;
  const ul = document.createElement('ul');
  ul.className = 'summary';
  for (const line of info.ok ? r.summary : []) {
    const li = document.createElement('li');
    li.textContent = line;
    ul.appendChild(li);
  }
  $('result-summary').replaceChildren(...(ul.children.length ? [ul] : []));
  const show = (key) => (r.steps.length === 1 ? r.steps[0][key] : r.steps.map((s) => s[key]));
  $('result-request').textContent = r.steps.length ? JSON.stringify(show('request'), null, 2) : '';
  $('result-response').textContent = r.steps.length ? JSON.stringify(show('response'), null, 2) : '';
  if (info.kind === 'offline') void refreshStatus();
}

async function run(title, fn, button) {
  if (!client) return;
  const buttons = document.querySelectorAll('button[data-action], #call-form button');
  for (const b of buttons) b.disabled = true;
  if (button) button.dataset.label = button.textContent;
  if (button) button.textContent = t('running');
  try {
    const r = await fn();
    renderResult({ title, ...r });
  } catch (e) {
    if (e instanceof HttpError && e.status === 401) return void logout();
    renderResult({ title, steps: [], summary: [], error: e instanceof HttpError ? e.message : t('netError') });
  } finally {
    for (const b of buttons) b.disabled = false;
    if (button) button.textContent = button.dataset.label;
  }
}

// ------------------------------------------------------------------ wiring
function init() {
  applyLang();
  $('lang').addEventListener('click', () => {
    lang = lang === 'en' ? 'ko' : 'en';
    store.set(LANG_STORE, lang);
    applyLang();
  });

  $('login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const key = $('key').value.trim();
    $('login-error').hidden = true;
    try {
      await login(key);
    } catch (e) {
      $('login-error').textContent = loginError(e);
      $('login-error').hidden = false;
    }
  });
  $('logout').addEventListener('click', () => void logout());
  $('refresh').addEventListener('click', () => void refreshStatus());

  for (const b of document.querySelectorAll('button[data-action]')) {
    b.addEventListener('click', () => {
      const action = ACTIONS[b.dataset.action];
      void run(b.textContent, async () => {
        const r = await action(client);
        if (b.dataset.action === 'tools') fillToolList();
        return r;
      }, b);
    });
  }

  $('call-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const name = $('tool').value.trim();
    let args;
    try {
      args = JSON.parse($('args').value || '{}');
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
    } catch {
      renderResult({ title: name || t('call'), steps: [], summary: [], error: t('badJson') });
      return;
    }
    void run(name, async () => {
      const names = await client.toolNames();
      fillToolList();
      if (!names.includes(name)) return { steps: [], summary: [], error: t('unknownTool') };
      const step = await client.callTool(name, args);
      return { steps: [step], summary: [] };
    });
  });

  const saved = store.get(KEY_STORE);
  if (saved) login(saved).catch(() => store.set(KEY_STORE, null));
}

function fillToolList() {
  const list = $('tool-list');
  list.replaceChildren(
    ...(client?.tools ?? []).map((tool) => {
      const o = document.createElement('option');
      o.value = tool.name;
      return o;
    }),
  );
}

init();
