import * as transport from './transport.js';

const byId = id => document.getElementById(id);
const svgNamespace = 'http://www.w3.org/2000/svg';
const goalStatuses = ['Не начата', 'В работе', 'Жду', 'Сделана', 'Не актуальна'];
const closedStatuses = new Set(['Сделана', 'Не актуальна', 'Дубль']);
const goalLabels = {title: 'Название', step: 'Ближайший шаг', status: 'Статус в Notion'};
const actions = {
  genie: {label: 'Поручить Джинну', icon: 'spark', tone: 'gold'},
  owner: {label: 'Сделаю сам', icon: 'person', tone: 'green'},
  remind: {label: 'Напомнить', icon: 'bell', tone: 'blue'}
};
const messages = {
  invite_expired: 'Время действия личной ссылки истекло. Получите новую ссылку в Telegram.',
  invite_used: 'Эту личную ссылку уже использовали. Джинн может прислать новую.',
  invite_invalid: 'Джинн не узнал ссылку. Запросите новую в личном чате.',
  pair_timeout: 'Время на подтверждение входа истекло. Откройте Джинна и запросите новую ссылку.',
  pair_rejected: 'Вход отклонён в Telegram. Для нового входа запросите другую ссылку.',
  session_expired: 'Сеанс завершён. Чтобы снова открыть кабинет, получите личную ссылку в Telegram.',
  offline: 'Нет связи с кабинетом. Проверьте подключение и попробуйте ещё раз.',
  relay_unavailable: 'Сервис связи с Джинном сейчас недоступен. Попробуйте подключиться ещё раз.',
  too_many_requests: 'Слишком много запросов подряд. Подождите немного и попробуйте ещё раз.',
  crypto_unavailable: 'Для входа нужен браузер с поддержкой защищённого соединения. Откройте личную ссылку в обычном браузере.',
  mac_offline: 'Джинн сейчас не отвечает. Повторите подключение, когда он будет на связи.',
  unavailable: 'Источник данных сейчас недоступен. Попробуйте ещё раз позже.',
  uncertain: 'Подтверждение действия пока не пришло. Обновите данные, чтобы проверить результат.',
  result_invalid: 'Не удалось подтвердить ответ Джинна. Обновите данные и проверьте результат.',
  not_found: 'Запись больше не доступна. Обновите список.',
  conflict: 'Эта запись успела измениться. Загрузите свежие данные, чтобы сверить изменения.',
  validation: 'Проверьте заполненные поля.'
};

const dialog = byId('detail');
let epoch = 0;
let authenticated = false;
let snapshot = null;
let loading = null;
let writing = false;
let fetchFailed = false;
let needsCheck = false;
let lastRead = 0;
let sessionDeadline = 0;
let expiryTimer = 0;
let selectedTab = 'goals';
let detail = null;
let restoreFocus = null;

function node(tag, className, value) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (value != null) element.textContent = String(value);
  return element;
}

function icon(name, extraClass = '') {
  const graphic = document.createElementNS(svgNamespace, 'svg');
  graphic.setAttribute('class', 'icon ' + extraClass);
  graphic.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svgNamespace, 'use');
  use.setAttribute('href', '#glyph-' + name);
  graphic.append(use);
  return graphic;
}

function button(label, className, activate, symbol) {
  const control = node('button', className);
  control.type = 'button';
  if (symbol) control.append(icon(symbol));
  control.append(node('span', '', label));
  if (activate) control.addEventListener('click', activate);
  return control;
}

function labeledBadge(label, tone) {
  const badge = node('span', 'badge', label);
  badge.dataset.tone = tone;
  return badge;
}

function notice(container, message, tone = 'success', extra) {
  container.replaceChildren();
  container.hidden = !message;
  if (!message) return;
  container.dataset.tone = tone;
  const copy = node('div');
  copy.append(node('span', '', message));
  if (extra) copy.append(extra);
  container.append(icon(tone === 'success' ? 'check' : 'alert'), copy);
}

function explanation(error) {
  if (typeof error?.message === 'string' && /[А-Яа-яЁё]/.test(error.message) &&
      ['validation', 'unavailable', 'not_found'].includes(error.code)) return error.message;
  return messages[error?.code] || 'Не удалось получить подтверждение. Проверьте подключение и обновите данные.';
}

function validDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function calendarDate(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return validDate(value + 'T12:00');
  return validDate(value);
}

function formatDate(date, options) {
  return new Intl.DateTimeFormat('ru-RU', options).format(date);
}

function dateText(value, withTime = false) {
  const date = calendarDate(value);
  if (!date) return '';
  const options = {day: 'numeric', month: 'short'};
  if (date.getFullYear() !== new Date().getFullYear()) options.year = 'numeric';
  if (withTime) Object.assign(options, {hour: '2-digit', minute: '2-digit'});
  return formatDate(date, options);
}

function updateCalendar() {
  const today = new Date();
  byId('today').textContent = formatDate(today, {day: 'numeric', month: 'long', year: 'numeric'}).replace(/\s?г\.$/, '');
  byId('today').dateTime = localInputValue(today).slice(0, 10);
  byId('header-date').hidden = false;
  byId('horizon-label').textContent = 'Горизонт до 31 декабря ' + today.getFullYear();
  const remaining = Math.round((Date.UTC(today.getFullYear(), 11, 31) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
  const plural = new Intl.PluralRules('ru').select(remaining);
  const days = {one: 'день', few: 'дня', many: 'дней', other: 'дня'};
  byId('desk-horizon').textContent = remaining ? 'До конца года ' + remaining + ' ' + days[plural] : 'Сегодня последний день года';
}

function setView(view) {
  document.body.dataset.view = view;
  const pairing = view === 'pairing';
  byId('hero-line').textContent = pairing ? 'Подтвердите вход' : 'Что продвинуть';
  byId('hero-accent').textContent = pairing ? 'в личный кабинет' : 'до конца года?';
  if (pairing) byId('horizon-label').textContent = 'Вход через Telegram';
  else updateCalendar();
}

function clearPrivate() {
  epoch++;
  authenticated = false;
  snapshot = null;
  loading = null;
  writing = false;
  fetchFailed = false;
  needsCheck = false;
  lastRead = 0;
  sessionDeadline = 0;
  window.clearTimeout(expiryTimer);
  detail = null;
  restoreFocus = null;
  if (dialog.open) dialog.close();
  for (const id of ['dialog-kicker', 'dialog-title', 'dialog-content', 'goal-list', 'wish-list', 'sync-date', 'pair-code', 'pair-details']) {
    byId(id).replaceChildren();
  }
  for (const id of ['activity', 'goals-notice', 'connection-notice', 'goals-count', 'wishes-count']) {
    byId(id).replaceChildren();
    byId(id).hidden = true;
  }
  byId('goal-filter').value = 'active';
  byId('filter-wrap').hidden = true;
  selectTab('goals');
}

function showGuest(message = '', retry = false) {
  clearPrivate();
  setView('guest');
  byId('entry-notice').textContent = message;
  byId('entry-notice').hidden = !message;
  byId('entry-retry').hidden = !retry;
}

function endSession(message) {
  showGuest(message);
  try { Promise.resolve(transport.disconnect()).catch(() => {}); } catch { /* Local state is already cleared. */ }
}

async function logout() {
  clearPrivate();
  const current = epoch;
  setView('connecting');
  byId('connection-text').textContent = 'Завершаю сеанс…';
  let delivered = false;
  try { delivered = await transport.disconnect(); } catch { /* Show the remote-session recovery command. */ }
  if (current !== epoch) return;
  showGuest(delivered ? 'Вы вышли из кабинета. Запрос на закрытие сеанса принят.' :
    'Данные из вкладки очищены. Подтверждение закрытия сеанса пока не пришло. Проверить и закрыть его можно командой /web_sessions в Telegram.');
}

async function enter() {
  if (window.self !== window.top) {
    return showGuest('Чтобы войти, откройте личную ссылку из Telegram в отдельной вкладке.');
  }
  const attempt = ++epoch;
  byId('connection-text').textContent = 'Открываю кабинет…';
  setView('connecting');
  try {
    const ready = await transport.connect({onPairing: ({code, device, expiresAt}) => {
      if (epoch !== attempt) return;
      setView('pairing');
      byId('pair-code').textContent = String(code);
      const deadline = validDate(expiresAt);
      const info = [device, deadline && 'Код действует до ' + formatDate(deadline, {hour: '2-digit', minute: '2-digit'})];
      byId('pair-details').textContent = info.filter(Boolean).join(' · ');
    }});
    if (epoch !== attempt) return;
    if (!ready) return showGuest();
    byId('pair-code').replaceChildren();
    byId('pair-details').replaceChildren();
    authenticated = true;
    sessionDeadline = transport.sessionExpiresAt?.() || Date.now() + 4 * 60 * 60 * 1000;
    expiryTimer = window.setTimeout(() => endSession(messages.session_expired), sessionDeadline - Date.now());
    setView('desk');
    renderLists();
    await readSnapshot();
  } catch (error) {
    if (epoch !== attempt) return;
    if (error?.code === 'session_expired') return endSession(messages.session_expired);
    showGuest(explanation(error), ['offline', 'mac_offline', 'relay_unavailable', 'too_many_requests', 'unavailable', 'uncertain'].includes(error?.code));
  }
}

function selectTab(name, focus = false) {
  selectedTab = name;
  for (const tabName of ['goals', 'wishes']) {
    const selected = tabName === name;
    const tab = byId('tab-' + tabName);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tabName + '-panel').hidden = !selected;
  }
  if (focus) byId('tab-' + name).focus();
}

function editable(scope) {
  return authenticated && Boolean(snapshot) && !fetchFailed && !needsCheck && (scope === 'wishes' || !snapshot.stale);
}

function syncControls() {
  const blocked = writing || Boolean(loading);
  byId('refresh').disabled = !authenticated || blocked;
  byId('refresh').setAttribute('aria-busy', String(Boolean(loading)));
  const refreshLabel = byId('refresh').querySelector('span');
  refreshLabel.textContent = loading ? 'Обновляю…' : 'Обновить';
  byId('dialog-close').disabled = writing;
  for (const control of document.querySelectorAll('[data-write]')) {
    const awaitingReview = dialog.contains(control) && (detail?.needsReview || detail?.gone);
    control.disabled = blocked || !editable(control.dataset.write) || Boolean(awaitingReview);
  }
  if (detail?.fieldset) detail.fieldset.disabled = writing;
  if (detail?.sync) detail.sync();
}

function updateSyncDate() {
  const date = validDate(snapshot?.updated_at);
  if (!date) return byId('sync-date').replaceChildren();
  const sameDay = new Date().toDateString() === date.toDateString();
  byId('sync-date').textContent = sameDay
    ? 'Обновлено в ' + formatDate(date, {hour: '2-digit', minute: '2-digit'})
    : 'Обновлено ' + dateText(date, true);
}

function readSnapshot() {
  if (!authenticated) return Promise.resolve(false);
  if (Date.now() >= sessionDeadline) {
    endSession(messages.session_expired);
    return Promise.resolve(false);
  }
  if (loading) return loading;
  const current = epoch;
  loading = Promise.resolve().then(() => transport.request('snapshot')).then(data => {
    if (epoch !== current) return false;
    if (!Array.isArray(data?.goals) || !Array.isArray(data?.wishes)) throw Object.assign(new Error(), {code: 'result_invalid'});
    snapshot = data;
    fetchFailed = false;
    needsCheck = false;
    lastRead = Date.now();
    notice(byId('connection-notice'), '');
    updateCalendar();
    updateSyncDate();
    renderLists();
    return true;
  }).catch(error => {
    if (epoch !== current) return false;
    if (error?.code === 'session_expired') {
      endSession(messages.session_expired);
      return false;
    }
    fetchFailed = true;
    const extra = snapshot ? ' На экране последние полученные данные.' : '';
    notice(byId('connection-notice'), explanation(error) + extra, 'error', retryControl());
    renderLists();
    return false;
  }).finally(() => {
    if (epoch !== current) return;
    loading = null;
    syncControls();
  });
  syncControls();
  return loading;
}

function retryControl(context) {
  return button('Обновить данные', 'text-button', async () => {
    if (writing || loading) return;
    if (context) await reconcile(context);
    else await readSnapshot();
  });
}

function badgeTone(status, state) {
  if (['Жду', 'Не начата'].includes(status)) return status === 'Жду' ? 'gold' : 'neutral';
  if (['review', 'verify', 'question', 'blocked', 'uncertain', 'historical'].includes(state)) return 'gold';
  if (['running', 'scheduled', 'queued', 'checking'].includes(state)) return 'blue';
  if (closedStatuses.has(status)) return 'neutral';
  return 'green';
}

function emptyRow(message, symbol) {
  const row = node('li', 'empty-state');
  const graphic = node('span', 'empty-symbol');
  graphic.append(icon(symbol));
  row.append(graphic, node('span', '', message));
  return row;
}

function metaPiece(value, symbol) {
  const piece = node('span', 'meta-piece');
  if (symbol) piece.append(icon(symbol));
  piece.append(node('span', '', value));
  return piece;
}

function recordFrame(item, group, symbol, tone, open) {
  const row = node('li', 'record');
  const figure = node('span', 'record-symbol');
  figure.dataset.tone = tone;
  figure.append(icon(symbol));
  const main = node('div', 'record-main');
  const meta = node('div', 'record-meta');
  if (item.status) meta.append(labeledBadge(item.status, badgeTone(item.status, item.state)));
  const title = button(item.title || (group === 'goals' ? 'Цель без названия' : 'Желание без названия'), 'record-title', () => open(title));
  title.dataset.record = group;
  title.dataset.recordId = String(item.id);
  title.append(icon('chevron', 'title-arrow'));
  main.append(meta, title);
  row.append(figure, main);
  return {row, main, meta};
}

function wishShortcut(id) {
  const link = button('Открыть желание №' + id, 'text-button wish-shortcut', async () => {
    const current = epoch;
    if (loading) await loading;
    if (!authenticated || current !== epoch) return;
    const wish = snapshot?.wishes.find(item => String(item.id) === String(id));
    if (wish) {
      selectTab('wishes', true);
      openWish(wish, link);
    } else {
      notice(byId('activity'), 'Желания №' + id + ' уже нет в текущем списке.', 'warning');
    }
  }, 'spark');
  link.setAttribute('aria-haspopup', 'dialog');
  return link;
}

function goalRow(goal) {
  const action = actions[goal.action];
  const frame = recordFrame(goal, 'goals', action?.icon || 'target', action?.tone || 'green', trigger => openGoal(goal, trigger));
  if (goal.group) frame.meta.append(metaPiece(goal.group));
  const due = dateText(goal.due);
  if (due) frame.meta.append(metaPiece('До ' + due, 'calendar'));
  if (goal.step) frame.main.append(node('p', 'step-preview', goal.step));
  if (goal.remind_at) {
    const when = dateText(goal.remind_at, true);
    if (when) {
      const extra = node('p', 'record-extra');
      extra.append(icon('bell'), node('span', '', 'Напоминание ' + when));
      frame.main.append(extra);
    }
  }
  if (goal.wish_id != null) {
    frame.main.append(wishShortcut(goal.wish_id));
  }
  if (!closedStatuses.has(goal.status)) {
    const controls = node('div', 'goal-actions');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', 'Действия с целью «' + (goal.title || 'Цель без названия') + '»');
    const start = button('Начать', 'button primary', () => openStart(goal, start));
    const done = button('Уже сделана', 'button', () => {
      mutate('save', {id: goal.id, version: goal.version, changes: {status: 'Сделана'}}, 'goals', done);
    });
    const remind = button(actions.remind.label, 'button', () => openReminder(goal, remind));
    start.setAttribute('aria-haspopup', 'dialog');
    remind.setAttribute('aria-haspopup', 'dialog');
    for (const control of [start, done, remind]) {
      control.dataset.write = 'goals';
      controls.append(control);
    }
    frame.main.append(controls);
  }
  return frame.row;
}

function wishRow(wish) {
  const frame = recordFrame(wish, 'wishes', 'spark', 'gold', trigger => openWish(wish, trigger));
  frame.meta.append(metaPiece('№' + wish.id));
  if (wish.summary) frame.main.append(node('p', 'step-preview wish-preview', wish.summary));
  if (wish.reviewable) {
    const control = button('Посмотреть результат', 'button', () => openWish(wish, control), 'check');
    const action = node('div', 'record-action');
    action.append(control);
    frame.row.append(action);
  }
  return frame.row;
}

function setCount(id, value) {
  byId(id).textContent = value == null ? '' : String(value);
  byId(id).hidden = value == null;
}

function renderLists() {
  const goalsList = byId('goal-list');
  const wishList = byId('wish-list');
  if (!snapshot) {
    const text = fetchFailed ? 'Данные пока недоступны.' : 'Загружаю данные…';
    goalsList.replaceChildren(emptyRow(text, 'target'));
    wishList.replaceChildren(emptyRow(text, 'spark'));
    return;
  }
  const activeGoals = snapshot.goals.filter(goal => !closedStatuses.has(goal.status));
  const all = byId('goal-filter').value === 'all';
  const goals = all ? snapshot.goals : activeGoals;
  byId('filter-wrap').hidden = activeGoals.length === snapshot.goals.length;
  byId('goals-title').textContent = all ? 'Все цели' : 'Ближайшие шаги';
  setCount('goals-count', goals.length || !(snapshot.stale || snapshot.partial) ? goals.length : null);
  setCount('wishes-count', snapshot.wishes.length);
  const sourceMessage = snapshot.stale
    ? 'Нет свежего ответа от Notion. Доступен просмотр последних полученных целей.'
    : snapshot.partial ? 'Notion передал часть целей. Можно обновить список позже.' : '';
  notice(byId('goals-notice'), sourceMessage, 'warning', sourceMessage ? retryControl() : null);
  const emptyGoals = snapshot.stale || snapshot.partial ? 'У Джинна пока нет доступных данных о целях.' : all ? 'Целей с меткой «до конца года» пока нет.' : 'Активных целей с меткой «до конца года» пока нет.';
  goalsList.replaceChildren(...(goals.length ? goals.map(goalRow) : [emptyRow(emptyGoals, 'target')]));
  wishList.replaceChildren(...(snapshot.wishes.length ? snapshot.wishes.map(wishRow) : [emptyRow('У Джинна пока нет текущих желаний.', 'spark')]));
  syncControls();
}

function focusLocation(trigger, scope, id) {
  const row = trigger.closest('.record');
  const index = row?.parentElement ? Array.from(row.parentElement.children).indexOf(row) : 0;
  return {trigger, scope, id: String(id), index};
}

function returnFocus(previous) {
  if (!previous || !authenticated || dialog.open) return;
  // WebKit can focus the enclosing main when a pressed button disappears.
  if (document.activeElement !== document.body && document.activeElement !== byId('main')) return;
  const {trigger, scope, id, index} = previous;
  if (trigger.isConnected && trigger.getClientRects().length && !trigger.disabled) {
    trigger.focus({preventScroll: true});
  } else if (scope === selectedTab) {
    const titles = Array.from(document.querySelectorAll('[data-record="' + scope + '"]'));
    const match = titles.find(title => title.dataset.recordId === id);
    const target = match || titles[Math.min(index, titles.length - 1)] || byId('tab-' + scope);
    target.focus({preventScroll: true});
  }
}

function openDialog(kind, item, trigger, kicker, title) {
  const context = {kind, id: item.id, version: item.version, baseline: item, needsReview: false, gone: false};
  detail = context;
  restoreFocus = focusLocation(trigger, kind === 'wish' ? 'wishes' : 'goals', item.id);
  byId('dialog-kicker').textContent = kicker;
  byId('dialog-title').textContent = title;
  byId('dialog-content').replaceChildren();
  return context;
}

function displayDialog() {
  syncControls();
  if (!dialog.open) dialog.showModal();
}

function closeDialog(confirmed = false) {
  if (dialog.open && (!writing || confirmed === true)) dialog.close();
}

function formFor(context) {
  const form = node('form', 'detail-form');
  context.fieldset = node('fieldset');
  context.notice = node('div', 'notice');
  context.notice.hidden = true;
  context.notice.setAttribute('role', 'status');
  context.actions = node('div', 'dialog-actions');
  form.append(context.fieldset, context.notice, context.actions);
  byId('dialog-content').append(form);
  return form;
}

function field(control, label, hint) {
  const element = node('label', 'field');
  element.append(node('span', '', label), control);
  if (hint) element.append(node('span', 'field-hint', hint));
  return element;
}

function notionLink(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)notion\.(so|site|com)$/.test(url.hostname)) return null;
  const link = node('a', 'notion-link', 'Открыть в Notion');
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.append(icon('arrow-up-right'));
  return link;
}

function saveControl(label, scope) {
  const control = button(label, 'button primary');
  control.type = 'submit';
  control.dataset.write = scope;
  return control;
}

function openGoal(goal, trigger) {
  const closed = closedStatuses.has(goal.status);
  const context = openDialog('goal', goal, trigger, goal.group || 'Цель из Notion',
    closed ? goal.title || 'Цель без названия' : 'Редактировать цель');
  const notion = notionLink(goal.url);
  if (closed) {
    const content = byId('dialog-content');
    content.append(labeledBadge(goal.status, badgeTone(goal.status)));
    if (goal.step) content.append(node('p', 'step-preview', goal.step));
    if (notion) content.append(notion);
    displayDialog();
    return;
  }
  const form = formFor(context);
  const title = node('input');
  title.required = true;
  title.maxLength = 500;
  title.value = goal.title || '';
  const step = node('textarea');
  step.rows = 3;
  step.maxLength = 2000;
  step.value = goal.step || '';
  const status = node('select');
  const options = new Set([goal.status, ...goalStatuses].filter(Boolean));
  for (const value of options) status.append(new Option(value, value));
  status.value = goal.status || goalStatuses[0];
  context.fieldset.append(field(title, goalLabels.title), field(step, goalLabels.step), field(status, goalLabels.status));
  const closing = node('p', 'dialog-note', 'После сохранения цель будет видна в разделе «Все цели».');
  context.fieldset.append(closing);
  const save = saveControl('Сохранить в Notion', 'goals');
  context.actions.append(save);
  if (notion) context.actions.append(notion);
  context.writeButton = save;
  const controls = {title, step, status};
  const changes = () => {
    const result = {};
    for (const [key, control] of Object.entries(controls)) {
      const value = control.value.trim();
      if (value !== String(context.baseline[key] ?? '').trim()) result[key] = value;
    }
    return result;
  };
  context.adopt = latest => {
    context.baseline = latest;
    context.version = latest.version;
    for (const [key, control] of Object.entries(controls)) control.value = latest[key] || '';
  };
  context.sync = () => {
    closing.hidden = !(closedStatuses.has(status.value) && !closedStatuses.has(context.baseline.status));
    save.disabled = writing || Boolean(loading) || context.gone || context.needsReview || !editable('goals') || !Object.keys(changes()).length;
  };
  form.addEventListener('input', () => { title.setCustomValidity(''); context.sync(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!title.value.trim()) {
      title.setCustomValidity('Введите название цели.');
      title.reportValidity();
      return;
    }
    if (!save.disabled) mutate('save', {id: goal.id, version: context.version, changes: changes()}, 'goals', save, context);
  });
  contextualSourceNotice(context, 'goals');
  displayDialog();
}

function openStart(goal, trigger) {
  const context = openDialog('start', goal, trigger, 'Начать работу', 'Кто займётся целью?');
  formFor(context);
  context.actions.classList.add('start-choices');
  context.fieldset.append(node('p', 'dialog-copy preserve', goal.title || 'Цель без названия'));
  for (const mode of ['owner', 'genie']) {
    const action = actions[mode];
    const control = button(action.label, 'button', () => {
      mutate('advance', {id: goal.id, version: context.version, mode}, 'goals', control, context);
    }, action.icon);
    control.dataset.write = 'goals';
    context.actions.append(control);
  }
  contextualSourceNotice(context, 'goals');
  displayDialog();
  context.actions.firstElementChild.focus();
}

function localInputValue(date) {
  const pad = value => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T' +
    pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function openReminder(goal, trigger) {
  const context = openDialog('remind', goal, trigger, 'Напоминание в Telegram', 'Когда напомнить?');
  const form = formFor(context);
  context.fieldset.append(node('p', 'dialog-copy preserve', goal.title));
  const input = node('input');
  input.type = 'datetime-local';
  input.required = true;
  input.min = localInputValue(new Date(Date.now() + 60000));
  const existing = validDate(goal.remind_at);
  if (existing && existing.getTime() > Date.now()) input.value = localInputValue(existing);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  context.fieldset.append(field(input, 'Дата и время', timezone ? 'Часовой пояс устройства — ' + timezone + '.' : 'Укажите местное время устройства.'));
  const save = saveControl('Поставить напоминание', 'goals');
  context.actions.append(save, button('Отмена', 'text-button', closeDialog));
  context.writeButton = save;
  context.sync = () => { save.disabled = writing || Boolean(loading) || context.needsReview || context.gone || !editable('goals'); };
  input.addEventListener('input', () => input.setCustomValidity(''));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const chosen = validDate(input.value);
    if (!chosen || chosen.getTime() <= Date.now() || localInputValue(chosen) !== input.value) {
      input.setCustomValidity('Выберите существующие дату и время в будущем.');
      input.reportValidity();
      return;
    }
    if (!save.disabled) mutate('advance', {id: goal.id, version: context.version, mode: 'remind', at: chosen.toISOString()}, 'goals', save, context);
  });
  contextualSourceNotice(context, 'goals');
  displayDialog();
}

function openWish(wish, trigger) {
  const context = openDialog('wish', wish, trigger, 'Желание №' + wish.id, wish.title || 'Желание Джинна');
  const content = byId('dialog-content');
  if (wish.status) {
    const status = node('div', 'wish-info');
    status.append(labeledBadge(wish.status, badgeTone(wish.status, wish.state)));
    content.append(status);
  }
  content.append(node('p', 'result-text', wish.summary || 'У этого желания пока нет описания результата.'));
  if (!wish.reviewable) {
    displayDialog();
    return;
  }
  const form = formFor(context);
  const note = node('textarea');
  note.maxLength = 2000;
  note.rows = 3;
  const reviseField = field(note, 'Что доработать?', 'Комментарий можно оставить пустым.');
  reviseField.hidden = true;
  context.fieldset.append(reviseField);
  const accept = saveControl('Принять результат', 'wishes');
  const revise = button('Вернуть на доработку', 'button', () => {
    reviseField.hidden = false;
    context.sync();
    note.focus();
  });
  revise.dataset.write = 'wishes';
  const cancelRevision = button('Назад', 'text-button', () => { reviseField.hidden = true; context.sync(); revise.focus(); });
  context.actions.append(accept, revise, cancelRevision);
  context.writeButton = accept;
  context.sync = () => {
    const revising = !reviseField.hidden;
    if (!writing) accept.querySelector('span').textContent = revising ? 'Отправить на доработку' : 'Принять результат';
    accept.disabled = revise.disabled = Boolean(loading) || writing || context.needsReview || context.gone || !editable('wishes');
    revise.hidden = revising;
    cancelRevision.hidden = !revising;
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (accept.disabled) return;
    const revising = !reviseField.hidden;
    const payload = {id: wish.id, version: context.version, decision: revising ? 'revise' : 'accept'};
    if (revising && note.value.trim()) payload.note = note.value.trim();
    mutate('wish_decision', payload, 'wishes', accept, context);
  });
  contextualSourceNotice(context, 'wishes');
  displayDialog();
}

function contextualSourceNotice(context, scope) {
  if (!editable(scope)) {
    notice(context.notice, 'Для действия нужны свежие данные. Попробуйте обновить их.', 'warning', retryControl(context));
  }
}

function recordFor(context) {
  const items = context.kind === 'wish' ? snapshot?.wishes : snapshot?.goals;
  return items?.find(item => String(item.id) === String(context.id));
}

function currentValues(latest) {
  const details = node('details', 'current-details');
  details.append(node('summary', '', 'Посмотреть текущие значения в Notion'));
  const values = node('dl');
  for (const [key, label] of Object.entries(goalLabels)) values.append(node('dt', '', label), node('dd', '', latest[key] || '—'));
  details.append(values);
  return details;
}

async function reconcile(context) {
  context.needsReview = true;
  if (context.notice) notice(context.notice, 'Загружаю актуальную версию…', 'warning');
  syncControls();
  const fresh = await readSnapshot();
  if (detail !== context || !authenticated) return;
  const scope = context.kind === 'wish' ? 'wishes' : 'goals';
  if (!fresh || !editable(scope)) {
    notice(context.notice, 'Свежая версия пока недоступна. Введённые значения сохранены в этой форме.', 'warning', retryControl(context));
    return;
  }
  const latest = recordFor(context);
  if (!latest || (context.kind === 'wish' ? !latest.reviewable : closedStatuses.has(latest.status))) {
    context.gone = true;
    notice(context.notice, 'В актуальном списке это действие уже недоступно. Можно закрыть окно.', 'warning');
    syncControls();
    return;
  }
  context.version = latest.version;
  context.needsReview = false;
  if (context.kind === 'goal') {
    const options = node('div');
    options.append(currentValues(latest), button('Загрузить эти значения в форму', 'text-button', () => {
      context.adopt(latest);
      notice(context.notice, 'В форме показана текущая версия из Notion.');
      context.sync();
    }));
    notice(context.notice, 'Свежая версия получена. Ваши правки остались в форме. Сверьте их перед сохранением.', 'warning', options);
  } else {
    if (context.kind === 'wish') {
      byId('dialog-title').textContent = latest.title;
      byId('dialog-content').querySelector('.result-text').textContent = latest.summary || 'Описание результата пока пусто.';
      const info = byId('dialog-content').querySelector('.wish-info');
      if (info) info.replaceChildren(labeledBadge(latest.status, badgeTone(latest.status, latest.state)));
    } else {
      context.fieldset.querySelector('.dialog-copy').textContent = latest.title || 'Цель без названия';
    }
    const reminder = context.kind === 'remind' && latest.remind_at ? ' Текущее напоминание — ' + dateText(latest.remind_at, true) + '.' : '';
    notice(context.notice, 'Свежая версия получена. Можно проверить и подтвердить действие ещё раз.' + reminder, 'warning');
  }
  syncControls();
}

async function mutate(operation, payload, scope, control, context = null) {
  if (writing || loading || !editable(scope) || control.disabled) return;
  const current = epoch;
  const origin = context ? restoreFocus : focusLocation(control, scope, payload.id);
  writing = true;
  const label = control.querySelector('span');
  const previous = label.textContent;
  label.textContent = operation === 'save' ? 'Сохраняю в Notion…' : 'Отправляю…';
  control.setAttribute('aria-busy', 'true');
  syncControls();
  notice(byId('activity'), '');
  if (context) notice(context.notice, '');
  try {
    const result = await transport.request(operation, payload);
    if (epoch !== current) return;
    if (typeof result?.message !== 'string' || !result.message.trim()) throw Object.assign(new Error(), {code: 'result_invalid'});
    if (context && detail === context) closeDialog(true);
    const confirmed = operation === 'save' && !/notion/i.test(result.message) ? 'Сохранено в Notion. ' + result.message : result.message;
    const wish = operation === 'advance' && payload.mode === 'genie' && result.wish_id != null
      ? wishShortcut(result.wish_id) : null;
    notice(byId('activity'), confirmed, 'success', wish);
    await readSnapshot();
  } catch (error) {
    if (epoch !== current) return;
    if (error?.code === 'session_expired') return endSession(messages.session_expired);
    const target = context?.notice || byId('activity');
    if (error?.code === 'conflict' || error?.code === 'not_found') {
      if (context) await reconcile(context);
      else {
        notice(target, explanation(error), 'warning');
        await readSnapshot();
      }
    } else if (error?.code === 'validation') {
      notice(target, explanation(error), 'error');
    } else {
      needsCheck = true;
      if (context) context.needsReview = true;
      notice(target, explanation(error) + ' Проверьте текущие данные перед повтором.', 'warning', retryControl(context));
    }
  } finally {
    if (epoch === current) {
      writing = false;
      control.removeAttribute('aria-busy');
      label.textContent = previous;
      syncControls();
      returnFocus(origin);
    }
  }
}

dialog.addEventListener('close', () => {
  if (dialog.open) return;
  const previous = restoreFocus;
  restoreFocus = null;
  detail = null;
  for (const id of ['dialog-content', 'dialog-title', 'dialog-kicker']) byId(id).replaceChildren();
  returnFocus(previous);
});
dialog.addEventListener('cancel', event => { if (writing) event.preventDefault(); });
byId('dialog-close').addEventListener('click', closeDialog);
byId('entry-retry').addEventListener('click', enter);
byId('pair-cancel').addEventListener('click', () => endSession('Подтверждение входа отменено.'));
byId('logout').addEventListener('click', logout);
byId('refresh').addEventListener('click', readSnapshot);
byId('goal-filter').addEventListener('change', renderLists);
for (const tab of ['goals', 'wishes']) {
  const control = byId('tab-' + tab);
  control.addEventListener('click', () => selectTab(tab));
  control.addEventListener('keydown', event => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'goals' : event.key === 'End' ? 'wishes' : tab === 'goals' ? 'wishes' : 'goals';
    selectTab(next, true);
  });
}
function refreshVisible() {
  if (!authenticated || document.hidden) return;
  if (Date.now() >= sessionDeadline) return endSession(messages.session_expired);
  if (!writing && !loading && Date.now() - lastRead > 30000) readSnapshot();
}
window.addEventListener('online', () => { if (authenticated && !writing) readSnapshot(); });
window.addEventListener('pageshow', event => { if (event.persisted && authenticated) readSnapshot(); });
window.addEventListener('focus', refreshVisible);
document.addEventListener('visibilitychange', refreshVisible);
window.setInterval(refreshVisible, 60000);
updateCalendar();
enter();
