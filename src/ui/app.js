const state = {
  tab: 'scheduled',
  jobs: [],
  services: [],
  observed: [],
  runs: [],
  notifications: [],
  profiles: [],
  selectedId: null,
  filter: '',
  shellReady: false,
  activeJobs: new Set(),
};

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${path} ${res.status}`);
  return data;
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function itemsForTab() {
  if (state.tab === 'scheduled') return state.jobs;
  if (state.tab === 'services') return state.services;
  if (state.tab === 'observed') return state.observed;
  if (state.tab === 'notifications') return state.notifications;
  return state.runs;
}

function filteredItems() {
  const items = itemsForTab();
  const q = state.filter.trim().toLowerCase();
  if (!q) return items;
  return items.filter((it) => JSON.stringify(it).toLowerCase().includes(q));
}

function syncSelectionAfterFilter() {
  const filtered = filteredItems();
  const ids = new Set(filtered.map((x) => x.id ?? x.run_id));
  if (!state.selectedId || !ids.has(state.selectedId)) {
    state.selectedId = filtered[0] ? (filtered[0].id ?? filtered[0].run_id) : null;
  }
}

function jobBadge(j) {
  if (j.enabled === false) return { dot: 'off', badge: 'status-badge off', text: '停止' };
  if (j.latestRun?.status === 'error') return { dot: 'err', badge: 'status-badge err', text: '直近失敗' };
  return { dot: '', badge: 'status-badge', text: '有効' };
}

function serviceBadge(s) {
  if (!s.enabled) return { dot: 'off', badge: 'status-badge off', text: '無効' };
  const rt = s.runtime;
  if (!rt) return { dot: 'off', badge: 'suspended-badge', text: '未起動' };
  const st = rt.state ?? 'unknown';
  const hc = rt.last_health_status;
  if (st === 'running' && hc === 'unhealthy') return { dot: 'warn', badge: 'status-badge warn', text: '不健康' };
  if (st === 'running') return { dot: '', badge: 'status-badge', text: hc === 'healthy' ? '稼働中' : st };
  if (st === 'stopped') return { dot: 'off', badge: 'status-badge off', text: '停止' };
  if (st === 'crash_loop') return { dot: 'err', badge: 'status-badge err', text: 'クラッシュループ' };
  return { dot: 'warn', badge: 'status-badge warn', text: st };
}

function observedBadge(o) {
  const run = o.observed?.running;
  if (run) return { dot: '', badge: 'status-badge', text: '稼働' };
  return { dot: 'off', badge: 'status-badge off', text: '停止' };
}

function badgeForItem(it) {
  if (state.tab === 'notifications') return { dot: it.read_at_ms ? 'off' : 'warn', badge: it.read_at_ms ? 'status-badge off' : 'status-badge warn', text: it.read_at_ms ? '既読' : '未読' };
  if (state.tab === 'services') return serviceBadge(it);
  if (state.tab === 'observed') return observedBadge(it);
  if (state.tab === 'runs') {
    const err = it.status === 'error';
    return { dot: err ? 'err' : '', badge: err ? 'status-badge err' : 'status-badge', text: it.status ?? '—' };
  }
  return jobBadge(it);
}

function usableText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function targetTitleForNotification(item) {
  return usableText(item.target_display_title) ?? usableText(item.target_title) ?? item.job_id ?? item.service_id ?? null;
}

function notificationDisplayTitle(item) {
  const target = targetTitleForNotification(item);
  if ((item.source === 'job' || item.source === 'service') && target) {
    return `${item.source === 'service' ? 'サービス' : 'ジョブ'}失敗: ${target}`;
  }
  return item.title ?? target;
}

function displayTitleFor(item, id) {
  if (state.tab === 'runs') return usableText(item.job_display_title) ?? usableText(item.job_title) ?? item.job_id ?? id;
  if (state.tab === 'notifications') return notificationDisplayTitle(item);
  return usableText(item.title) ?? usableText(item.description) ?? id;
}

function primaryMetaFor(item) {
  if (state.tab === 'runs') return item.started_at_ms ? new Date(item.started_at_ms).toLocaleString('ja-JP') : '—';
  return item.scheduleLabel ?? item.description ?? (item.created_at_ms ? new Date(item.created_at_ms).toLocaleString('ja-JP') : item.harness ?? '—');
}

function secondaryMetaFor(item) {
  if (state.tab === 'runs') return item.trigger ?? '—';
  return item.enabled === false ? '停止中' : item.nextRunLabel ?? item.model ?? item.group ?? '—';
}

function renderTabs() {
  const tabs = document.getElementById('tabs');
  tabs.replaceChildren();
  const defs = [
    ['scheduled', `定期実行 (${state.jobs.length})`],
    ['services', `常駐サービス (${state.services.length})`],
    ['observed', `外部観測 (${state.observed.length})`],
    ['runs', '実行履歴'],
    ['notifications', `通知 (${state.notifications.filter(n => !n.read_at_ms).length})`],
  ];
  for (const [key, label] of defs) {
    const b = el('button', `tab${state.tab === key ? ' active' : ''}`, label);
    b.onclick = () => {
      state.tab = key;
      state.selectedId = null;
      syncSelectionAfterFilter();
      renderTabs();
      renderTopActions();
      renderListPane();
      renderDetailPane();
    };
    tabs.append(b);
  }
}

function renderSummary() {
  const box = document.getElementById('summary-block');
  if (!box) return;
  const fails = state.runs.filter((r) => r.status === 'error').length;
  box.replaceChildren(
    el('div', 'summary-counts', null),
  );
  const counts = box.firstChild;
  const add = (n, label) => {
    const wrap = el('span', '');
    wrap.append(el('span', 'count tabular', String(n)), el('span', 'count-label', label));
    counts.append(wrap);
  };
  add(state.jobs.length, '定期ジョブ');
  add(state.services.filter((s) => s.enabled).length, '常駐（有効）');
  add(state.observed.length, '外部観測');
  add(fails, '失敗（最新30実行）');
}

function renderTopActions() {
  const box = document.getElementById('topbar-actions');
  box.replaceChildren();
  if (state.tab === 'scheduled' || state.tab === 'services') {
    const create = el('button', 'primary', '＋ 新規作成');
    create.onclick = () => openEditor(null);
    box.append(create);
  }
  const reload = el('button', '', '設定リロード');
  reload.onclick = async () => { await api('/api/reload', { method: 'POST' }); await loadData(); };
  box.append(reload);
}

function renderListPane() {
  const body = document.getElementById('list-body');
  if (!body) return;
  syncSelectionAfterFilter();
  const filtered = filteredItems();
  body.replaceChildren();
  if (!filtered.length) {
    body.append(el('p', 'row-meta', '該当する項目がありません'));
    return;
  }
  for (const it of filtered) {
    const id = it.id ?? it.run_id;
    const row = el('div', `launchd-row${state.selectedId === id ? ' selected' : ''}`);
    row.onclick = () => { state.selectedId = id; renderListPane(); renderDetailPane(); };
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.click(); } };
    const b = badgeForItem(it);
    row.append(
      el('span', `launchd-status-dot ${b.dot}`.trim()),
      el('span', 'row-title', displayTitleFor(it, id)),
      el('span', 'row-meta tabular', primaryMetaFor(it)),
      el('span', 'row-meta tabular', secondaryMetaFor(it)),
      el('span', b.badge, b.text),
    );
    body.append(row);
  }
}

function selectedItem() {
  const all = itemsForTab();
  return all.find((x) => (x.id ?? x.run_id) === state.selectedId) ?? filteredItems()[0] ?? null;
}

function renderDetailPane() {
  const pane = document.getElementById('detail-pane');
  if (!pane) return;
  const item = selectedItem();
  pane.replaceChildren();
  if (!item) {
    pane.append(el('p', 'row-meta', '一覧から選択してください'));
    return;
  }
  const id = item.id ?? item.run_id;
  const head = el('div', '');
  const displayTitle = displayTitleFor(item, id);
  head.append(el('h2', '', state.tab === 'runs' ? `${displayTitle} の実行` : displayTitle));
  const b = badgeForItem(item);
  head.append(el('span', b.badge, b.text));
  pane.append(head);

  const actions = el('div', 'btn-row');
  if (state.tab === 'scheduled' || state.tab === 'services') {
    const edit = el('button', '', '編集');
    edit.onclick = () => openEditor(item);
    const del = el('button', 'danger', '削除');
    del.onclick = () => confirmDelete(item);
    actions.append(edit, del);
  }
  if (state.tab === 'scheduled') {
    actions.append(actionBtn('今すぐ実行', '', () => executeFromUI(item, false)));
    actions.append(actionBtn('実行設定を確認', '', () => executeFromUI(item, true)));
    actions.append(actionBtn(item.enabled === false ? '再開' : '一時停止', '', () => api(`/api/jobs/${id}/${item.enabled === false ? 'resume' : 'pause'}`, { method: 'POST' }).then(loadData)));
  }
  if (state.tab === 'services') {
    actions.append(actionBtn(item.runtime?.state === 'running' ? '再起動' : '開始', '', () => api(`/api/services/${id}/${item.runtime?.state === 'running' ? 'restart' : 'start'}`, { method: 'POST' }).then(loadData)));
    actions.append(actionBtn('停止', '', () => api(`/api/services/${id}/stop`, { method: 'POST' }).then(loadData)));
    if (item.expose?.localUrl) {
      actions.append(actionBtn('ローカル画面', '', () => window.open(item.expose.localUrl, '_blank')));
    }
  }
  if (state.tab === 'notifications') {
    if (!item.read_at_ms) actions.append(actionBtn('既読にする', '', () => api(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }).then(loadData)));
    const targetId = item.service_id ?? item.job_id;
    if (targetId) actions.append(actionBtn(item.service_id ? '対象サービスを開く' : '対象ジョブを開く', '', async () => {
      const items = item.service_id ? state.services : state.jobs;
      if (!items.some(entry => entry.id === targetId)) { alert('対象は削除されています。通知内容はこの画面で確認できます。'); return; }
      state.tab = item.service_id ? 'services' : 'scheduled'; state.selectedId = targetId; state.filter = '';
      document.getElementById('topbar-search').value = '';
      renderChrome(); renderListPane(); renderDetailPane();
    }));
  }
  if (state.tab === 'runs' && item.job_id) actions.append(actionBtn('対象ジョブを開く', '', async () => {
    if (!state.jobs.some(j => j.id === item.job_id)) { alert('対象ジョブは削除されています。実行ログはこの画面で確認できます。'); return; }
    state.tab = 'scheduled'; state.selectedId = item.job_id; state.filter = '';
    document.getElementById('topbar-search').value = '';
    renderChrome(); renderListPane(); renderDetailPane();
  }));
  if (state.activeJobs.has(id)) {
    for (const button of actions.querySelectorAll('button')) button.disabled = true;
    pane.append(el('p', 'row-meta', '実行中…'));
  }
  pane.append(actions);

  const dl = el('dl', 'meta-grid');
  const add = (k, v) => { dl.append(el('dt', '', k), el('dd', '', String(v ?? '—'))); };
  if (state.tab === 'scheduled') {
    add('説明', item.description);
    add('スケジュール', item.scheduleLabel);
    add('次回実行', item.enabled === false ? '停止中' : item.nextRunLabel);
    add('実行方法', item.harness === 'claude-skill' ? 'Claude Code' : item.harness === 'codex-skill' ? 'Codex' : item.harness);
    add('モデル', item.model);
    add('推論', item.reasoning || '—');
    add('グループ', item.group);
  } else if (state.tab === 'services') {
    add('説明', item.description);
    add('状態', item.runtime?.state);
    add('ヘルス', item.runtime?.last_health_status ?? '—');
    add('PID', item.runtime?.pid ?? '—');
    add('実行方法', item.harness === 'claude-skill' ? 'Claude Code' : item.harness === 'codex-skill' ? 'Codex' : item.harness);
    add('コマンド', item.commandPreview);
    const restart = item.restart;
    add('再起動', restart?.policy === 'always' ? '終了後に自動再起動' : restart?.policy === 'on-failure' ? '失敗時に自動再起動' : '自動再起動しない');
    if (restart?.crashLoopThreshold) add('連続失敗時', `${restart.crashLoopThreshold.withinSeconds}秒間に${restart.crashLoopThreshold.failures}回失敗したら停止`);
    add('直近終了コード', item.runtime?.last_exit_code);
  } else if (state.tab === 'observed') {
    add('説明', item.description);
    add('ラベル', item.source?.label);
    add('PID', item.observed?.pid ?? '—');
    add('稼働', item.observed?.running ? 'yes' : 'no');
  } else if (state.tab === 'notifications') {
    add('発生時刻', new Date(item.created_at_ms).toLocaleString('ja-JP'));
    add('内容', item.message);
    add(item.service_id ? '対象サービス' : '対象ジョブ', targetTitleForNotification(item));
  } else {
    add('対象ジョブ', item.job_display_title ?? item.job_title ?? item.job_id ?? item.jobId);
    add('状態', item.status);
    add('要約', item.summary);
    add('終了コード', item.exit_code);
    if (item.error_message) add('失敗理由', item.error_message);
    if (item.warnings_json) add('警告', item.warnings_json);
    if (item.resume_hint) add('再開情報', item.resume_hint);
    add('時刻', item.started_at_ms != null ? new Date(item.started_at_ms).toLocaleString('ja-JP') : (item.started_at ?? item.startedAt));
  }
  pane.append(dl);

  if (item.promptPreview || item.commandPreview) {
    pane.append(el('h3', '', 'プロンプト / コマンド'));
    pane.append(el('div', 'prompt-box', item.exec?.with?.prompt ?? item.exec?.stdin ?? item.commandPreview));
  }

  if (state.tab === 'services') {
    pane.append(el('h3', '', 'サービスログ'));
    const logBox = el('div', 'prompt-box', '読み込み中…'); pane.append(logBox);
    api(`/api/services/${encodeURIComponent(id)}/logs`).then(j => { logBox.textContent = j.log || 'ログはまだありません'; }).catch(e => { logBox.textContent = e.message; });
  }
  if (state.tab === 'notifications' && item.service_id) {
    pane.append(el('h3', '', 'サービスログ'));
    const logBox = el('div', 'prompt-box', '読み込み中…'); pane.append(logBox);
    api(`/api/notifications/${encodeURIComponent(item.id)}/log`).then(j => { logBox.textContent = j.log || 'ログはまだありません'; }).catch(e => { logBox.textContent = e.message; });
  }
  if (state.tab === 'scheduled' || (state.tab === 'runs' && item.job_id) || (state.tab === 'notifications' && item.job_id)) {
    const logJobId = state.tab === 'scheduled' ? id : item.job_id;
    const runId = state.tab === 'scheduled' ? null : item.run_id;
    pane.append(el('h3', '', runId ? '対象の実行ログ' : '直近ログ'));
    const logBox = el('div', 'prompt-box', '読み込み中…');
    pane.append(logBox);
    api(`/api/logs/${encodeURIComponent(logJobId)}${runId ? `?runId=${encodeURIComponent(runId)}` : ''}`).then((j) => { logBox.textContent = j.log || '—'; }).catch(() => { logBox.textContent = '—'; });
  }
}

async function executeFromUI(item, dryRun) {
  if (!dryRun && !confirm(`「${usableText(item.title) ?? usableText(item.description) ?? item.id}」を今すぐ実行します。登録済みの指示やコマンドによる操作が実際に行われます。実行しますか？`)) return;
  if (state.activeJobs.has(item.id)) return;
  state.activeJobs.add(item.id);
  const pane = document.getElementById('detail-pane');
  const message = el('div', 'prompt-box', dryRun ? '実行設定を確認中…' : '実行中…');
  message.setAttribute('role', 'status'); pane.append(message);
  let result;
  try {
    result = await api(`/api/jobs/${encodeURIComponent(item.id)}/${dryRun ? 'dry-run' : 'run-now'}`, { method: 'POST' });
  } finally { state.activeJobs.delete(item.id); }
  if (dryRun) { message.textContent = JSON.stringify(result, null, 2); return; }
  await loadData();
  if (result.runId) {
    state.tab = 'runs'; state.selectedId = result.runId; state.filter = '';
    document.getElementById('topbar-search').value = '';
    renderChrome(); renderListPane(); renderDetailPane();
  } else {
    document.getElementById('detail-pane').append(el('div', 'prompt-box', JSON.stringify(result, null, 2)));
  }
}

function actionBtn(label, cls, fn) {
  const b = el('button', cls, label);
  b.onclick = async () => {
    b.disabled = true;
    try { await fn(); } catch (e) { alert(e.message); } finally { b.disabled = false; }
  };
  return b;
}

function ensureShell() {
  if (state.shellReady) return;
  const app = document.getElementById('app');
  app.replaceChildren();
  const summary = el('div', 'summary-block');
  summary.id = 'summary-block';
  app.append(summary);
  const layout = el('div', 'layout');
  const listSec = el('div', 'launchd-section');
  listSec.append(el('div', 'list-toolbar', null));
  const toolbar = listSec.querySelector('.list-toolbar');
  toolbar.append(el('span', 'row-meta', '一覧'));
  listSec.append(el('div', 'list-body', null));
  listSec.querySelector('.list-body').id = 'list-body';
  layout.append(listSec, el('div', 'detail', null));
  layout.querySelector('.detail').id = 'detail-pane';
  app.append(layout);
  state.shellReady = true;

  const search = document.getElementById('topbar-search');
  search.addEventListener('input', () => {
    state.filter = search.value.toLowerCase();
    syncSelectionAfterFilter();
    renderListPane();
    renderDetailPane();
  });
}

function renderChrome() {
  renderTabs();
  renderSummary();
  renderTopActions();
}

function openEditor(item) {
  const opener = document.activeElement;
  const openerText = opener?.textContent;
  const restoreFocus = () => {
    if (opener?.isConnected) opener.focus();
    else {
      const target = [...document.querySelectorAll('#detail-pane button, #topbar-actions button')].find(button => button.textContent === openerText);
      (target ?? document.getElementById('topbar-search'))?.focus();
    }
  };
  const root = document.getElementById('modal-root');
  root.classList.remove('hidden');
  root.setAttribute('aria-hidden', 'false');
  root.replaceChildren();
  const card = el('div', 'modal-card');
  const isService = state.tab === 'services' || item?.kind === 'service';
  card.append(el('h2', '', item ? '編集' : (isService ? '常駐サービスを作成' : '定期ジョブを作成')));

  const form = el('form', 'form-grid');
  const fields = {};
  const addField = (name, label, type = 'text', value = '') => {
    const row = el('div', 'form-row');
    const caption = el('label', '', label);
    caption.htmlFor = `editor-${name}`;
    row.append(caption);
    const input = type === 'textarea' ? el('textarea') : el(type === 'select' ? 'select' : 'input');
    if (type !== 'textarea' && type !== 'select') input.type = type;
    input.name = name;
    input.id = `editor-${name}`;
    if (type === 'textarea') input.value = value;
    else if (type === 'select') { /* options added later */ }
    else input.value = value;
    input.initialValue = input.value;
    fields[name] = input;
    row.append(input);
    form.append(row);
  };

  const sched = item?.schedule ?? { type: 'calendar', hour: 9, minute: 0, weekday: 'weekdays', timezone: 'Asia/Tokyo' };
  const hasRules = Boolean(sched.rules);
  const exec = item?.exec ?? { profile: state.profiles[0]?.id ?? '', with: { prompt: '', model: '', cwd: '' }, command: [] };

  addField('id', 'ID', 'text', item?.id ?? `job-${crypto.randomUUID()}`);
  addField('title', 'タイトル', 'text', item?.title ?? item?.description ?? '');
  addField('description', '説明', 'textarea', item?.description ?? '');
  fields.title.required = !item;
  addField('enabled', '有効 (true/false)', 'text', String(item?.enabled ?? true));
  if (!isService) {
    addField('scheduleType', 'スケジュール種別 (calendar / interval)', 'text', sched.type ?? 'calendar');
    addField('hour', '時 (calendar)', 'number', String(sched.hour ?? 9));
    addField('minute', '分 (calendar)', 'number', String(sched.minute ?? 0));
    addField('weekday', '曜日 (weekdays/weekends/daily/0-6)', 'text', String(sched.weekday ?? ''));
    addField('everySeconds', '間隔秒 (interval)', 'number', String(sched.everySeconds ?? 300));
    addField('profile', 'プロファイル (空=CLI)', 'text', exec.profile ?? '');
    addField('command', 'コマンドと引数（JSON配列）', 'textarea', JSON.stringify(exec.command ?? [], null, 2));
    addField('model', 'モデル', 'text', exec.with?.model ?? '');
    addField('reasoning', 'Codex 推論強度', 'text', exec.with?.codexReasoningEffort ?? '');
    addField('prompt', '指示', 'textarea', exec.with?.prompt ?? exec.stdin ?? '');
    addField('cwd', 'cwd', 'text', exec.cwd ?? exec.with?.cwd ?? '');
    addField('timeoutSeconds', 'timeoutSeconds', 'number', String(item?.timeoutSeconds ?? 900));
    addField('preventSleep', 'preventSleep', 'text', String(item?.preventSleep ?? true));
  } else {
    addField('autostart', 'autostart', 'text', String(item?.autostart ?? true));
    addField('command', 'コマンドと引数（JSON配列）', 'textarea', JSON.stringify(exec.command ?? [], null, 2));
    addField('healthUrl', 'healthcheck URL', 'text', item?.healthcheck?.url ?? '');
    addField('localUrl', 'expose.localUrl', 'text', item?.expose?.localUrl ?? '');
  }

  const select = (name, choices) => {
    const previous = fields[name];
    if (!previous) return;
    const input = el('select');
    input.id = previous.id;
    input.name = name;
    const values = choices.map(([value, label]) => [String(value), label]);
    if (!values.some(([value]) => value === previous.value)) values.push([previous.value, `${previous.value || '未指定'}（現在の設定）`]);
    for (const [value, label] of values) {
      const option = el('option', '', label);
      option.value = value;
      input.append(option);
    }
    input.value = previous.value;
    input.initialValue = previous.initialValue;
    previous.replaceWith(input);
    fields[name] = input;
  };
  const label = (name, text) => { fields[name].parentElement.querySelector('label').textContent = text; };
  select('enabled', [['true', '有効'], ['false', '停止']]);
  label('enabled', '実行状態');
  if (isService) {
    select('autostart', [['true', '自動で起動'], ['false', '手動で起動']]);
    label('autostart', '起動方法');
  } else {
    select('preventSleep', [['true', '実行中はスリープを防ぐ'], ['false', 'スリープを許可']]);
    label('preventSleep', '実行中のスリープ');
    label('timeoutSeconds', '実行の制限時間（秒）');
    label('cwd', '作業ディレクトリ');
    select('scheduleType', [['calendar', '曜日・時刻を指定'], ['interval', '一定間隔で実行']]);
    label('scheduleType', '繰り返し');
    select('hour', Array.from({ length: 24 }, (_, i) => [i, `${i}時`]));
    select('minute', Array.from({ length: 60 }, (_, i) => [i, `${i}分`]));
    addField('calendarMode', '実行する日', 'text', sched.monthday !== undefined ? 'monthly' : 'weekly');
    select('calendarMode', [['weekly', '曜日を指定'], ['monthly', '毎月の日付を指定']]);
    addField('monthday', '毎月の日付', 'text', String(sched.monthday ?? 1));
    select('monthday', Array.from({ length: 31 }, (_, i) => [i + 1, `${i + 1}日`]));
    fields.monthday.parentElement.append(el('p', 'row-meta', '指定日がない月は実行しません。'));
    select('weekday', [['', sched.monthday ? `毎月${sched.monthday}日（現在の設定）` : '毎日'], ['daily', '毎日'], ['weekdays', '平日'], ['weekends', '土日'], ...['日','月','火','水','木','金','土'].map((d, i) => [i, `${d}曜日`])]);
    label('weekday', '実行する日');
    label('hour', '実行時刻・時');
    label('minute', '実行時刻・分');
    label('everySeconds', '実行間隔（秒）');
    const runtimeLabel = (profile) => {
      const names = (profile.command ?? []).map(part => part.split('/').at(-1));
      if (names[0] === 'claude' || names.includes('run-claude.mjs')) return 'Claude Codeで実行';
      if (names[0] === 'codex' || names.includes('run-codex.mjs')) return 'Codexで実行';
      return '登録済みコマンドで実行';
    };
    select('profile', [['', 'CLIコマンドを直接実行'], ...state.profiles.map(p => [p.id, state.profiles.filter(other => runtimeLabel(other) === runtimeLabel(p)).length > 1 ? `${runtimeLabel(p)}（${p.id}）` : runtimeLabel(p)])]);
    label('profile', '実行方法');
    label('reasoning', 'モデルの推論強度');
    const help = el('p', 'row-meta');
    help.setAttribute('role', 'status');
    fields.profile.parentElement.append(help);
    const drafts = new Map();
    let activeProfile = fields.profile.value;
    const updateExecution = (reset = false) => {
      const profile = fields.profile.value;
      if (reset) {
        drafts.set(activeProfile, { model: fields.model.value, reasoning: fields.reasoning.value });
        const draft = drafts.get(profile) ?? { model: '', reasoning: '' };
        // Select elements need a matching option before assigning a restored value.
        for (const name of ['model', 'reasoning']) {
          const option = el('option', '', draft[name]);
          option.value = draft[name];
          fields[name].append(option);
          fields[name].value = draft[name];
        }
        activeProfile = profile;
      }
      const selectedProfile = state.profiles.find(p => p.id === profile);
      const options = selectedProfile?.modelOptions ?? (selectedProfile?.models ?? []).map(id => ({ id, label: id }));
      fields.profile.resultProtocol = selectedProfile?.resultProtocol ?? 'envelope-file';
      select('model', [['', '実行方法の既定値'], ...options.map(m => [m.id, `${m.label ?? m.id}${m.configuredOnly ? '（登録済み・対応未確認）' : ''}`])]);
      const updateReasoning = (modelChanged = false) => {
        if (modelChanged) fields.reasoning.value = '';
        const model = options.find(m => m.id === fields.model.value) ?? (!fields.model.value ? options.find(m => m.isDefault) : undefined);
        const efforts = model?.reasoningEfforts ?? [];
        select('reasoning', [['', '既定値'], ...efforts.map(value => [value, value])]);
        fields.reasoning.parentElement.hidden = !profile || (!efforts.length && !fields.reasoning.value);
      };
      fields.model.onchange = () => updateReasoning(true);
      updateReasoning();
      fields.model.parentElement.hidden = !profile;
      fields.command.parentElement.hidden = !!profile;
      if (!profile) help.textContent = '指定したコマンドを直接実行します。プロンプトは標準入力へ渡します。';
      else if (!selectedProfile) help.textContent = '現在の実行方法を取得できません。既存の設定は保持します。';
      else if (selectedProfile.modelStatus === 'unavailable') help.textContent = selectedProfile.modelError || 'モデル候補を取得できません。既存の設定は保持します。';
      else if (selectedProfile.modelStatus === 'official-aliases') help.textContent = 'Claude Codeの公式モデル指定名です。利用できるモデルはアカウント・接続先・管理者設定によって異なります。候補への表示は利用許可を保証しません。';
      else if (selectedProfile.modelStatus === 'runtime-catalog') help.textContent = 'Codex CLIから取得したモデルです。モデルを選ぶと対応する推論強度を選択できます。';
      else help.textContent = '登録済み設定のモデルを表示しています。実行環境の対応モデル一覧は取得できません。';
    };
    fields.profile.onchange = () => updateExecution(true);
    updateExecution();
    const rulesNote = el('p', 'row-meta', '時刻は組（rules）で設定されています。変更は設定ファイル（YAML）で行い、「設定リロード」を押します。画面で保存しても組は変わりません。');
    fields.scheduleType.parentElement.append(rulesNote);
    const updateSchedule = () => {
      const calendar = fields.scheduleType.value === 'calendar';
      const single = calendar && !hasRules;
      for (const name of ['hour','minute']) fields[name].parentElement.hidden = !single;
      fields.calendarMode.parentElement.hidden = !single;
      fields.weekday.parentElement.hidden = !single || fields.calendarMode.value === 'monthly';
      fields.monthday.parentElement.hidden = !single || fields.calendarMode.value !== 'monthly';
      fields.everySeconds.parentElement.hidden = calendar;
      rulesNote.hidden = !hasRules;
      fields.scheduleType.disabled = hasRules;
    };
    fields.scheduleType.onchange = updateSchedule;
    fields.calendarMode.onchange = updateSchedule;
    updateSchedule();
    form.append(el('p', 'row-meta', `時刻の基準: ${sched.timezone ?? 'Asia/Tokyo'}。保存後は詳細画面で次回実行と実行履歴を確認できます。`));
  }
  const commandEditor = el('div', 'form-row');
  commandEditor.append(el('h3', '', '実行ファイルと引数'));
  const argumentList = el('div');
  const addArgument = el('button', '', '引数を追加');
  addArgument.type = 'button';
  let argumentsDraft = [...(exec.command ?? [])];
  if (!argumentsDraft.length) argumentsDraft = [''];
  const syncCommand = () => {
    fields.command.value = JSON.stringify(argumentsDraft, null, 2);
    fields.command.setCustomValidity('');
  };
  const renderArguments = () => {
    argumentList.replaceChildren();
    argumentsDraft.forEach((value, index) => {
      const row = el('div', 'form-row');
      const caption = el('label', '', index === 0 ? '実行ファイル' : `引数 ${index}`);
      const input = el('textarea');
      input.id = `editor-argument-${index}`;
      caption.htmlFor = input.id;
      input.rows = 1;
      input.value = value;
      input.oninput = () => { argumentsDraft[index] = input.value; syncCommand(); };
      row.append(caption, input);
      if (index > 0) {
        const remove = el('button', '', `引数 ${index} を削除`);
        remove.type = 'button';
        remove.onclick = () => {
          argumentsDraft.splice(index, 1); syncCommand(); renderArguments();
          (argumentList.querySelector(`#editor-argument-${Math.min(index, argumentsDraft.length - 1)}`) ?? addArgument).focus();
        };
        row.append(remove);
      }
      argumentList.append(row);
    });
  };
  addArgument.onclick = () => {
    argumentsDraft.push(''); syncCommand(); renderArguments();
    argumentList.querySelector(`#editor-argument-${argumentsDraft.length - 1}`).focus();
  };
  fields.command.oninput = () => {
    try {
      const args = JSON.parse(fields.command.value);
      if (!Array.isArray(args) || !args.length || args.some(value => typeof value !== 'string')) throw new Error();
      argumentsDraft = args;
      fields.command.setCustomValidity('');
      renderArguments();
    } catch { fields.command.setCustomValidity('文字列のJSON配列を入力してください。'); }
  };
  renderArguments();
  commandEditor.append(argumentList, addArgument, el('p', 'row-meta', '引数は1件ずつ入力します。空の引数と改行もそのまま渡します。'));
  commandEditor.hidden = !!fields.profile?.value;
  fields.profile?.addEventListener('change', () => { commandEditor.hidden = !!fields.profile.value; });
  const ordered = isService
    ? ['title', 'description', 'command', 'enabled', 'autostart']
    : ['title', 'description', 'profile', 'model', 'reasoning', 'prompt', 'command', 'scheduleType', 'calendarMode', 'weekday', 'monthday', 'hour', 'minute', 'everySeconds', 'enabled'];
  const advanced = el('details', 'editor-advanced');
  advanced.append(el('summary', '', '高度な設定'));
  for (const name of ordered) form.append(name === 'command' ? commandEditor : fields[name].parentElement);
  for (const name of ['id', 'cwd', 'timeoutSeconds', 'preventSleep', 'healthUrl', 'localUrl', 'command']) {
    if (fields[name]) advanced.append(fields[name].parentElement);
  }
  if (!isService) {
    const scheduleConfirmation = el('p', 'row-meta');
    scheduleConfirmation.setAttribute('role', 'status');
    const updateConfirmation = () => {
      const stopped = fields.enabled.value === 'false' ? '現在は停止設定です。' : '';
      if (fields.scheduleType.value === 'interval') {
        scheduleConfirmation.textContent = `${stopped}実行予定: ${fields.everySeconds.value}秒ごと。`;
      } else if (hasRules) {
        scheduleConfirmation.textContent = `${stopped}実行予定: ${item.scheduleLabel}（${sched.timezone ?? 'Asia/Tokyo'}）。`;
      } else {
        const day = fields.calendarMode.value === 'monthly' ? `毎月${fields.monthday.value}日` : fields.weekday.selectedOptions[0]?.textContent ?? '毎日';
        scheduleConfirmation.textContent = `${stopped}実行予定: ${day} ${fields.hour.value.padStart(2, '0')}:${fields.minute.value.padStart(2, '0')}（${sched.timezone ?? 'Asia/Tokyo'}）。`;
      }
    };
    form.addEventListener('input', updateConfirmation);
    form.addEventListener('change', updateConfirmation);
    updateConfirmation();
    form.append(scheduleConfirmation);
  }
  form.append(advanced);
  fields.command.parentElement.append(el('p', 'row-meta', '実行ファイルと引数を文字列のJSON配列で指定します。例: ["node", "my script.js", "hello world"]。空白と空の引数を保持します。'));
  fields.id.required = true;
  if (item) fields.id.readOnly = true;
  for (const name of ['timeoutSeconds', 'everySeconds']) if (fields[name]) { fields[name].min = '1'; fields[name].step = '1'; }
  const errBox = el('div', 'form-error');
  errBox.setAttribute('role', 'alert');
  const actions = el('div', 'form-actions');
  const cancel = el('button', '', 'キャンセル');
  cancel.type = 'button';
  let saving = false;
  cancel.onclick = () => { if (saving) return; root.classList.add('hidden'); root.setAttribute('aria-hidden', 'true'); root.replaceChildren(); restoreFocus(); };
  const save = el('button', 'primary', '保存');
  save.onclick = async () => {
    if (saving) return;
    try {
      errBox.textContent = '';
      if ([...advanced.querySelectorAll('input, select, textarea')].some(input => !input.validity.valid)) advanced.open = true;
      if (!form.reportValidity()) return;
      const payload = buildPayload(fields, isService, item);
      saving = true;
      save.disabled = true;
      cancel.disabled = true;
      save.textContent = '保存中…';
      const base = isService ? '/api/services' : '/api/jobs';
      if (item) await api(`${base}/${encodeURIComponent(item.id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      else await api(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      root.classList.add('hidden'); root.setAttribute('aria-hidden', 'true');
      root.replaceChildren();
      try { await loadData(); } finally { restoreFocus(); }
    } catch (e) {
      errBox.textContent = e.message;
    } finally {
      saving = false;
      save.disabled = false;
      cancel.disabled = false;
      save.textContent = '保存';
    }
  };
  actions.append(cancel, save);
  card.append(form, errBox, actions);
  root.append(card);
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', item ? '設定を編集' : '新規作成');
  fields.title.focus();
  card.onkeydown = (event) => {
    if (event.key === 'Escape') cancel.click();
    if (event.key !== 'Tab') return;
    const controls = [...card.querySelectorAll('input, select, textarea, button, summary')].filter(n => !n.disabled && !n.closest('[hidden]') && (n.tagName === 'SUMMARY' || !n.closest('details') || n.closest('details').open));
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  form.onsubmit = (event) => { event.preventDefault(); save.click(); };
}

function buildPayload(fields, isService, existing) {
  const titleChanged = fields.title && fields.title.value !== fields.title.initialValue;
  const title = fields.title?.value.trim() ?? '';
  if ((!existing || titleChanged) && !title) throw new Error('タイトルを入力してください。');
  const command = () => {
    let args;
    try { args = JSON.parse(fields.command.value); } catch { throw new Error('コマンドは文字列のJSON配列で入力してください。'); }
    if (!Array.isArray(args) || !args.length || args.some(arg => typeof arg !== 'string') || !args[0].trim()) throw new Error('実行ファイルと引数を文字列のJSON配列で入力してください。');
    return args;
  };
  const applyCalendarDay = schedule => {
    if (fields.calendarMode?.value === 'monthly') {
      const day = Number(fields.monthday.value);
      if (!Number.isInteger(day) || day < 1 || day > 31) throw new Error('毎月の日付は1〜31日から選択してください。');
      schedule.monthday = day;
      delete schedule.weekday;
    } else {
      delete schedule.monthday;
      const day = fields.weekday.value;
      if (day) schedule.weekday = /^\d+$/.test(day) ? Number(day) : day;
      else delete schedule.weekday;
    }
  };
  if (existing) {
    const entry = structuredClone(existing);
    for (const key of ['harness', 'model', 'reasoning', 'promptPreview', 'commandPreview', 'nextRun', 'nextRunLabel', 'scheduleLabel', 'latestRun', 'runtime']) delete entry[key];
    const changed = (name) => fields[name] && fields[name].value !== fields[name].initialValue;
    const value = (name) => fields[name].value.trim();
    if (titleChanged) entry.title = title;
    if (changed('id')) entry.id = value('id');
    if (changed('description')) entry.description = fields.description.value;
    for (const key of ['enabled', 'autostart', 'preventSleep']) if (changed(key)) entry[key] = value(key) !== 'false';
    if (changed('timeoutSeconds')) entry.timeoutSeconds = Number(value('timeoutSeconds'));
    if (!isService) {
      if (changed('scheduleType')) {
        entry.schedule = value('scheduleType') === 'interval'
          ? { type: 'interval', everySeconds: Number(value('everySeconds')) }
          : { type: 'calendar', timezone: existing.schedule.timezone ?? 'Asia/Tokyo', hour: Number(value('hour')), minute: Number(value('minute')) };
      }
      for (const key of entry.schedule.type === 'interval' ? ['everySeconds'] : ['hour', 'minute']) {
        if (changed(key)) entry.schedule[key] = Number(value(key));
      }
      if (entry.schedule.type === 'calendar' && ['scheduleType', 'calendarMode', 'monthday', 'weekday'].some(changed)) applyCalendarDay(entry.schedule);
      if (changed('profile')) {
        if (value('profile')) {
          delete entry.exec.command;
          entry.exec.profile = value('profile');
          entry.exec.resultProtocol = fields.profile.resultProtocol ?? 'envelope-file';
          entry.exec.with = { ...entry.exec.with, prompt: fields.prompt.value, model: value('model'), cwd: value('cwd'), codexReasoningEffort: value('reasoning') };
        } else {
          delete entry.exec.profile;
          delete entry.exec.with;
          entry.exec.command = command();
          entry.exec.resultProtocol = 'exit-code';
          entry.exec.cwd = value('cwd');
          entry.exec.stdin = fields.prompt.value;
        }
      }
      for (const [field, key] of [['model', 'model'], ['reasoning', 'codexReasoningEffort'], ['prompt', 'prompt'], ['cwd', 'cwd']]) {
        if (!changed(field)) continue;
        const target = entry.exec.profile ? (entry.exec.with ??= {}) : entry.exec;
        const targetKey = !entry.exec.profile && field === 'prompt' ? 'stdin' : key;
        target[targetKey] = field === 'prompt' ? fields[field].value : value(field);
      }
    } else {
      if (changed('healthUrl')) {
        if (value('healthUrl')) entry.healthcheck = { type: 'http', intervalSeconds: 60, timeoutSeconds: 5, unhealthyThreshold: 3, onUnhealthy: 'restart', ...entry.healthcheck, url: value('healthUrl') };
        else delete entry.healthcheck;
      }
      if (changed('localUrl')) {
        if (value('localUrl')) entry.expose = { ...entry.expose, localUrl: value('localUrl') };
        else delete entry.expose;
      }
    }
    if (changed('command') && !entry.exec.profile) entry.exec.command = command();
    return entry;
  }
  const id = fields.id.value.trim();
  const enabled = fields.enabled.value.trim() !== 'false';
  if (isService) {
    const cmd = command();
    const entry = {
      kind: 'service',
      id,
      group: existing?.group ?? 'custom',
      title,
      description: fields.description.value,
      enabled,
      autostart: fields.autostart.value.trim() !== 'false',
      restart: existing?.restart ?? {
        policy: 'always',
        minDelaySeconds: 5,
        maxDelaySeconds: 60,
        crashLoopThreshold: { failures: 5, withinSeconds: 300 },
      },
      stop: existing?.stop ?? { signal: 'SIGTERM', graceSeconds: 10 },
      exec: cmd.length ? { command: cmd } : existing?.exec,
    };
    const url = fields.healthUrl.value.trim();
    if (url) {
      entry.healthcheck = {
        type: 'http',
        url,
        intervalSeconds: 60,
        timeoutSeconds: 5,
        unhealthyThreshold: 3,
        onUnhealthy: 'restart',
      };
    }
    const local = fields.localUrl.value.trim();
    if (local) entry.expose = { localUrl: local };
    return entry;
  }

  const schedType = fields.scheduleType.value.trim() || 'calendar';
  const schedule = schedType === 'interval'
    ? { type: 'interval', everySeconds: Number(fields.everySeconds.value) || 300 }
    : {
      type: 'calendar',
      timezone: 'Asia/Tokyo',
      hour: Number(fields.hour.value),
      minute: Number(fields.minute.value),
    };
  if (schedType === 'calendar') applyCalendarDay(schedule);

  const profile = fields.profile.value.trim();
  const cmd = profile ? [] : command();
  let exec;
  if (profile) {
    exec = {
      profile,
      with: {
        prompt: fields.prompt.value,
        model: fields.model.value.trim() || undefined,
        cwd: fields.cwd.value.trim() || undefined,
        codexReasoningEffort: fields.reasoning.value.trim() || undefined,
      },
      resultProtocol: fields.profile.resultProtocol ?? 'envelope-file',
    };
  } else {
    exec = { command: cmd.length ? cmd : ['node', '-e', 'console.log("ok")'], resultProtocol: 'exit-code' };
    if (!cmd.length) throw new Error('実行するコマンドを入力してください。');
    if (fields.prompt.value) exec.stdin = fields.prompt.value;
    if (fields.cwd.value.trim()) exec.cwd = fields.cwd.value.trim();
  }

  return {
    kind: 'scheduled',
    id,
    group: existing?.group ?? 'custom',
    title,
      description: fields.description.value,
    enabled,
    schedule,
    timeoutSeconds: Number(fields.timeoutSeconds.value) || 900,
    preventSleep: fields.preventSleep.value.trim() !== 'false',
    retry: existing?.retry ?? { mode: 'zero-side-effect' },
    exec,
  };
}

async function confirmDelete(item) {
  const id = item.id;
  if (!confirm(`「${id}」を削除しますか？`)) return;
  const base = state.tab === 'services' ? '/api/services' : '/api/jobs';
  await api(`${base}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  state.selectedId = null;
  await loadData();
}

async function loadData() {
  const [jobs, services, observed, runs, health, profiles, notifications] = await Promise.all([
    api('/api/jobs'),
    api('/api/services'),
    api('/api/observed'),
    api('/api/runs?limit=30'),
    api('/api/health'),
    api('/api/profiles').catch(() => []),
    api('/api/notifications'),
  ]);
  state.jobs = jobs;
  state.services = services;
  state.observed = observed;
  state.runs = runs;
  state.profiles = profiles;
  state.notifications = notifications;
  document.getElementById('bind-pill').textContent = `127.0.0.1:${health?.port ?? 18770}`;
  const msg = document.getElementById('load-msg');
  if (msg) msg.remove();
  ensureShell();
  renderChrome();
  renderListPane();
  renderDetailPane();
}

loadData().catch((err) => {
  const app = document.getElementById('app');
  app.replaceChildren(el('p', 'form-error', err.message));
});
setInterval(() => {
  if (!document.getElementById('modal-root').classList.contains('hidden') || state.activeJobs.size) return;
  loadData().catch(() => { document.getElementById('bind-pill').textContent = '接続失敗・表示は前回取得時の情報です'; });
}, 30_000);