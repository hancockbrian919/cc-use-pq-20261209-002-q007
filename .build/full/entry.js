class ApiError extends Error {
  constructor(response, payload) {
    super(payload?.message ?? '工作台请求失败');
    this.status = response.status;
    this.code = payload?.code;
    this.details = payload?.details;
  }
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(response, payload);
  return payload;
}

function clientFor(id, signal) {
  const base = '/api/profiles/' + encodeURIComponent(id);
  return {
    read: version => request(base + (version === undefined ? '' : '?version=' + encodeURIComponent(version)), undefined, signal),
    history: () => request(base + '/history', undefined, signal),
    preview: body => request(base + '/preview', body, signal),
    publish: body => request(base + '/publish', body, signal),
    trial: body => request(base + '/trial', body, signal),
    exportUrl: version => base + '/export?version=' + encodeURIComponent(version),
  };
}

const getCatalog = signal => request('/api/catalog', undefined, signal);
const getProfiles = signal => request('/api/profiles', undefined, signal);

function node(tag, properties = {}, ...content) {
  const element = document.createElement(tag);
  for (const [property, value] of Object.entries(properties)) {
    if (property === 'className') element.className = value;
    else if (property.startsWith('on')) element.addEventListener(property.slice(2), value);
    else if (property !== 'list' && property in element) element[property] = value;
    else element.setAttribute(property, value);
  }
  element.append(...content.flat().filter(value => value !== null && value !== undefined));
  return element;
}

const heading = (title, detail) => node('header', { className: 'section-heading' },
  node('h2', {}, title),
  detail ? node('p', {}, detail) : null,
);

function select(label, options, value) {
  const field = node('select', { 'aria-label': label },
    options.map(option => node('option', { value: option.id }, option.label)));
  field.value = String(value);
  return field;
}

function table(headers, rows) {
  return node('div', { className: 'table-scroll' },
    node('table', {},
      node('thead', {}, node('tr', {}, headers.map(header => node('th', { scope: 'col' }, header)))),
      node('tbody', {}, rows.map(row => node('tr', {}, row.map(cell => node('td', {}, cell))))),
    ),
  );
}

function keySequence(sequence) {
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

const field = (label, input) => node('label', { className: 'field' }, node('span', {}, label), input);
const button = (label, click, className = '') => node('button', { type: 'button', onclick: click, className }, label);

function reportError(element, error) {
  element.replaceChildren(node('p', { className: 'notice error', role: 'alert' }, error.message));
  if (Array.isArray(error.details)) {
    element.append(node('ul', { className: 'notice error' },
      error.details.map(issue => node('li', {}, issue.rows.join(' / ') + ' · ' + issue.message))));
  }
}

function localDate(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(timestamp));
}

async function renderOverview(context) {
  const { profile, api, openTrial, labels } = context;
  const history = await api.history();
  if (!context.active()) return;
  const { version } = profile;
  const links = node('div', { className: 'actions' },
    button('用此版本试按', () => openTrial(version.number)),
    node('a', { className: 'button-link', href: api.exportUrl(version.number), download: '' }, '导出配置'),
  );
  const profileTable = table(
    ['动作', '生效场景', '物理键序列'],
    version.snapshot.bindings.map(binding => [
      labels.action(binding.action),
      labels.scope(binding.scope),
      keySequence(binding.sequence),
    ]),
  );
  const historyTable = table(
    ['版本', '发布时间', '说明', '配列', '导出'],
    history.map(record => [
      'v' + record.number,
      localDate(record.timestamp),
      record.note,
      labels.device(record.device),
      node('a', { href: api.exportUrl(record.number), download: '' }, '导出 v' + record.number),
    ]),
  );
  context.mount.replaceChildren(
    heading('当前正式配置', '组合等待 ' + version.snapshot.gap + ' 毫秒'),
    links,
    version.snapshot.bindings.length ? profileTable : node('p', { className: 'notice' }, '此版本没有快捷绑定'),
    heading('发布记录'),
    historyTable,
  );
}

const views = {
  overview: async () => ({ render: renderOverview }),
  editor: () => Promise.resolve().then(function () { return editor; }),
  trial: () => Promise.resolve().then(function () { return trialView; }),
  'review-links': () => Promise.resolve().then(function () { return reviewLinks; }),
};

const sidebar = document.querySelector('#profiles');
const title = document.querySelector('#profile-title');
const subtitle = document.querySelector('#profile-subtitle');
const status = document.querySelector('#status');
const navigation = document.querySelector('#navigation');
const mount = document.querySelector('#view');
const drafts = new Map();
let controller;
let catalog;
let currentId;
let currentView = 'overview';
let trialVersion;
let trialDraft = false;

function labelFor(list, id) {
  return list.find(value => value.id === id)?.label ?? id;
}

function renderSidebar(profiles) {
  sidebar.replaceChildren(...profiles.map(profile => {
    const choose = button(profile.label, () => {
      currentId = profile.id;
      trialVersion = undefined;
      trialDraft = false;
      show('overview');
    }, 'profile-choice');
    choose.setAttribute('aria-current', String(profile.id === currentId));
    choose.append(node('span', {}, 'v' + profile.head + ' · ' + profile.count + ' 项绑定'));
    return choose;
  }));
}

function openTrial(version, draft = false) {
  trialVersion = version;
  trialDraft = draft;
  return show('trial');
}

async function show(view) {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentView = view;
  const active = () => !signal.aborted;
  const api = clientFor(currentId, signal);
  const id = currentId;
  status.textContent = '正在加载';
  mount.replaceChildren();
  for (const item of navigation.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
  }
  try {
    const [profiles, profile, module] = await Promise.all([
      getProfiles(signal),
      api.read(),
      views[view](),
    ]);
    if (!active()) return;
    title.textContent = profile.label;
    subtitle.textContent = 'v' + profile.version.number + ' · ' + labelFor(catalog.devices, profile.version.snapshot.device);
    renderSidebar(profiles);
    const viewContext = {
      mount,
      api,
      catalog,
      profile,
      active,
      draft: drafts.get(id),
      draftTrial: trialDraft,
      trialVersion,
      labels: {
        action: action => labelFor(catalog.actions, action),
        scope: scope => labelFor(catalog.scopes, scope),
        device: device => labelFor(catalog.devices, device),
      },
      saveDraft: draft => drafts.set(id, draft),
      forgetDraft: () => drafts.delete(id),
      openTrial,
      published: () => show('overview'),
    };
    await module.render(viewContext);
    if (!active()) return;
    status.textContent = '';
    mount.dataset.view = view;
    performance.mark('workbench:' + view + ':ready');
  } catch (error) {
    if (!active()) return;
    status.textContent = '';
    reportError(mount, error);
  }
}

navigation.addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view && currentId && view !== currentView) {
    trialVersion = undefined;
    trialDraft = false;
    show(view);
  }
});

try {
  const [masterCatalog, profiles] = await Promise.all([getCatalog(), getProfiles()]);
  catalog = masterCatalog;
  currentId = profiles[0]?.id;
  if (currentId) await show('overview');
  else status.textContent = '没有可用档案';
} catch (error) {
  reportError(mount, error);
}

function makeDraft(profile) {
  return {
    base: profile.version.number,
    snapshot: structuredClone(profile.version.snapshot),
    note: '',
  };
}

function issueList(title, issues, kind) {
  if (!issues.length) return null;
  return node('div', { className: 'notice ' + kind },
    node('h3', {}, title),
    node('ul', {}, issues.map(issue =>
      node('li', {}, (issue.rows.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message))),
  );
}

function showReview(target, review) {
  const changes = review.changes;
  target.replaceChildren(...[
    review.stale ? node('p', { className: 'notice error' },
      '编辑基线 v' + review.base + '，当前正式版 v' + review.head) : null,
    issueList('阻塞问题', review.blockers, 'error'),
    issueList('需要确认的等待', review.warnings, 'warning'),
    changes ? node('p', { className: 'notice' },
      changes.added.length + ' 项新增 · ' + changes.changed.length + ' 项修改 · ' +
      changes.removed.length + ' 项删除' + (changes.device ? ' · 更换配列' : '') +
      (changes.gap ? ' · 更新等待时间' : '')) : null,
  ].filter(Boolean));
}

function rowRecord(binding, index, context, refresh, remove, device) {
  const action = select('动作 ' + binding.id, context.catalog.actions, binding.action);
  const scope = select('场景 ' + binding.id, context.catalog.scopes, binding.scope);
  const sequence = node('input', {
    'aria-label': '序列 ' + binding.id,
    size: 30,
    value: binding.sequence.join(' '),
    list: 'device-key-codes',
  });
  const keyList = index === 0 ? node('datalist', { id: 'device-key-codes' },
    device.codes.map(code => node('option', { value: code }))) : null;
  action.addEventListener('change', () => {
    binding.action = action.value;
    refresh();
  });
  scope.addEventListener('change', () => {
    binding.scope = scope.value;
    refresh();
  });
  sequence.addEventListener('input', () => {
    binding.sequence = sequence.value.trim().split(/\s+/).filter(Boolean);
    refresh();
  });
  return [binding.id, action, scope, node('div', {}, sequence, keyList), button('删除 ' + binding.id, remove)];
}

function render$2(context) {
  let draft = context.draft ?? makeDraft(context.profile);
  let epoch = 0;
  let pending = false;
  const { mount, api, catalog, profile } = context;
  const review = node('div', { id: 'review-result', role: 'status', 'aria-live': 'polite' });
  const editorTable = node('div');
  const baseStatus = node('p', { className: 'notice', id: 'draft-base' });
  const device = select('物理配列', catalog.devices, draft.snapshot.device);
  const gap = node('input', { type: 'number', min: 200, max: 2000, step: 10, value: draft.snapshot.gap });
  const note = node('input', { type: 'text', maxLength: 200, value: draft.note, placeholder: '说明本次修改的用途' });
  const release = button('发布正式版本', publish, 'primary');
  const preview = button('校验变更', validate);
  const sandbox = button('试按当前草稿', () => context.openTrial(draft.base, true));
  const add = button('添加绑定', addBinding);

  function invalidate() {
    epoch++;
    context.saveDraft(draft);
    review.replaceChildren();
    release.disabled = true;
    sandbox.disabled = true;
  }

  function updateTable() {
    const selected = catalog.devices.find(item => item.id === draft.snapshot.device);
    editorTable.replaceChildren(table(['标识', '动作', '场景', '物理键序列', '操作'],
      draft.snapshot.bindings.map((binding, index) => rowRecord(binding, index, context, invalidate, () => {
        if (pending) return;
        draft.snapshot.bindings.splice(index, 1);
        invalidate();
        updateTable();
      }, selected))));
    add.disabled = pending || draft.snapshot.bindings.length >= catalog.limits.rows;
  }

  function addBinding() {
    const known = new Set(draft.snapshot.bindings.map(binding => binding.id));
    let number = 1;
    while (known.has('custom-' + number)) number++;
    draft.snapshot.bindings.push({
      id: 'custom-' + number,
      action: catalog.actions[0].id,
      scope: 'write',
      sequence: [],
    });
    invalidate();
    updateTable();
  }

  function updateBase() {
    baseStatus.textContent = '编辑基线 v' + draft.base + (draft.base !== profile.version.number
      ? ' · 当前正式版 v' + profile.version.number : '');
  }

  function reset() {
    draft = makeDraft(profile);
    device.value = draft.snapshot.device;
    gap.value = draft.snapshot.gap;
    note.value = draft.note;
    invalidate();
    updateBase();
    updateTable();
  }

  async function validate() {
    const revision = ++epoch;
    preview.disabled = true;
    release.disabled = true;
    sandbox.disabled = true;
    try {
      const result = await api.preview({ base: draft.base, draft: draft.snapshot });
      if (!context.active() || revision !== epoch) return;
      showReview(review, result);
      release.disabled = !result.compatible || !result.changed || result.stale;
      sandbox.disabled = !result.compatible;
    } catch (error) {
      if (context.active() && revision === epoch) reportError(review, error);
    } finally {
      if (context.active()) preview.disabled = pending;
    }
  }

  async function publish() {
    pending = true;
    const group = mount.querySelector('fieldset');
    group.disabled = true;
    try {
      await api.publish({ base: draft.base, draft: draft.snapshot, note: draft.note });
      context.forgetDraft();
      if (context.active()) await context.published();
    } catch (error) {
      if (context.active()) {
        reportError(review, error);
        release.disabled = error.code !== 'note';
      }
    } finally {
      pending = false;
      group.disabled = false;
    }
  }

  device.addEventListener('change', () => {
    draft.snapshot.device = device.value;
    invalidate();
    updateTable();
  });
  gap.addEventListener('input', () => {
    draft.snapshot.gap = gap.value === '' ? null : Number(gap.value);
    invalidate();
  });
  note.addEventListener('input', () => {
    draft.note = note.value;
    context.saveDraft(draft);
  });

  updateBase();
  updateTable();
  invalidate();
  mount.replaceChildren(
    heading('编辑物理键绑定', '组合以空格隔开，修饰键和物理键以 + 相连'),
    baseStatus,
    node('fieldset', {},
      node('div', { className: 'fields' },
        field('物理配列', device), field('组合等待毫秒数', gap),
        button('从当前正式版重开', reset)),
      editorTable,
      node('div', { className: 'actions' }, add, preview, sandbox),
      field('发布说明', note),
      review,
      node('div', { className: 'actions' }, release),
    ),
  );
}

var editor = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$2
});

const reasons = {
  complete: '序列完成',
  timeout: '等待结束',
  'different-key': '输入了其他键',
  scope: '切换场景',
  cancel: '取消试按',
};

function parseLine(line, index) {
  const match = line.trim().match(/^(\d+)\s+(\S+)$/);
  if (!match) throw new Error('第 ' + (index + 1) + ' 行需要毫秒数和一个事件');
  const time = Number(match[1]);
  const token = match[2];
  if (token === 'wait' || token === 'cancel') return { time, type: token };
  if (token.startsWith('@')) return { time, type: 'scope', scope: token.slice(1) };
  if (token.startsWith('~')) return { time, type: 'key', stroke: token.slice(1), repeat: true };
  return { time, type: 'key', stroke: token };
}

function parseEvents(value) {
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine(line, index));
  }
  return events;
}

function outcomeCells(entry, labels) {
  const strokes = entry.sequence ?? [entry.stroke];
  return [
    entry.time + ' ms',
    labels.scope(entry.scope),
    keySequence(strokes),
    entry.type === 'action' ? labels.action(entry.action) : entry.type === 'discard' ? '取消待定序列' : '无匹配',
    reasons[entry.reason] ?? '',
  ];
}

function showReport(report, labels) {
  const source = report.source === 'draft' ? '基于 v' + report.version + ' 的草稿' : '正式版 v' + report.version;
  const pending = report.pending;
  return node('section', { 'aria-label': '试按结果' },
    heading(source, '结束场景 ' + labels.scope(report.finalScope) + ' · 时钟 ' + report.clock + ' ms'),
    report.outcomes.length
      ? table(['时间', '场景', '组合', '动作', '原因'], report.outcomes.map(entry => outcomeCells(entry, labels)))
      : node('p', { className: 'notice' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', keySequence(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  );
}

async function render$1(context) {
  const profiles = await context.api.history();
  if (!context.active()) return;
  const choices = profiles.map(profile => ({ id: profile.number, label: '正式版 v' + profile.number }));
  if (context.draft) choices.unshift({ id: 'draft', label: '编辑草稿 · v' + context.draft.base });
  const chosen = context.draftTrial ? 'draft' : context.trialVersion ?? context.profile.version.number;
  const source = select('试按来源', choices, chosen);
  const scope = select('起始场景', context.catalog.scopes.filter(item => item.id !== 'all'), 'write');
  const sample = select('试按样例', context.catalog.trials, context.catalog.trials[0].id);
  const input = node('textarea', { 'aria-label': '试按序列', rows: 7, maxLength: 16000 });
  const result = node('div', { id: 'trial-result', role: 'status' });
  const launch = button('回放试按', play, 'primary');
  let revision = 0;

  function invalidate() {
    revision++;
    result.replaceChildren();
  }

  function useSample() {
    const fixture = context.catalog.trials.find(candidate => candidate.id === sample.value);
    scope.value = fixture.scope;
    input.value = fixture.text;
    invalidate();
  }

  async function play() {
    const requestRevision = ++revision;
    launch.disabled = true;
    try {
      const body = { scope: scope.value, events: parseEvents(input.value) };
      if (source.value === 'draft') {
        body.version = context.draft.base;
        body.draft = context.draft.snapshot;
      } else {
        body.version = Number(source.value);
      }
      const report = await context.api.trial(body);
      if (context.active() && revision === requestRevision) result.replaceChildren(showReport(report, context.labels));
    } catch (error) {
      if (context.active() && revision === requestRevision) reportError(result, error);
    } finally {
      launch.disabled = false;
    }
  }

  useSample();
  for (const control of [source, scope, input]) control.addEventListener('input', invalidate);
  sample.addEventListener('change', useSample);
  context.mount.replaceChildren(
    heading('试按回放', '以相对时间录入测试事件。试按使用这里的序列，不读取实际键盘记录。'),
    node('div', { className: 'fields' }, field('来源', source), field('起始场景', scope), field('样例', sample)),
    field('试按事件', input),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件。用 @layout 切换场景，wait 等待，cancel 取消，~ 标记长按产生的重复事件。'),
    node('div', { className: 'actions' }, launch),
    result,
  );
}

var trialView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$1
});

const LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => 'Key' + letter);
const DIGITS = [...'0123456789'].map(digit => 'Digit' + digit);
const NAVIGATION = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'];
const EDITING = ['Escape', 'Enter', 'Space', 'Tab', 'Backspace', 'Delete', 'Minus', 'Equal', 'Comma', 'Period', 'Slash'];
const FUNCTION = Array.from({ length: 12 }, (_, index) => 'F' + (index + 1));
const NUMBER_PAD = [...'0123456789'].map(digit => 'Numpad' + digit).concat('NumpadEnter', 'NumpadAdd');
const MODIFIERS = ['Control', 'Alt', 'Shift', 'Meta'];

const makeDevice = (id, label, groups, unavailable) => ({
  id,
  label,
  groups,
  unavailable,
  codes: [...new Set(groups.flatMap(group => group.codes))],
});

const commonGroups = [
  { label: '字母', codes: LETTERS },
  { label: '数字', codes: DIGITS },
  { label: '编辑', codes: EDITING },
  { label: '方向', codes: NAVIGATION.slice(0, 4) },
];

const desktop = makeDevice('desk', '桌面全尺寸', [
  ...commonGroups,
  { label: '功能', codes: FUNCTION },
  { label: '扩展方向', codes: NAVIGATION.slice(4) },
  { label: '数字区', codes: NUMBER_PAD },
], ['Alt+F4', 'Meta+KeyL']);

const portable = makeDevice('travel', '便携配列', [
  ...commonGroups,
  { label: '功能', codes: FUNCTION.slice(0, 6) },
], ['Alt+Tab', 'Meta+KeyL']);

const devices = new Map([
  [desktop.id, desktop],
  [portable.id, portable],
]);

const scopes = [
  { id: 'all', label: '全部场景' },
  { id: 'write', label: '撰写' },
  { id: 'layout', label: '排版' },
  { id: 'present', label: '演示' },
];
const hasScope = id => scopes.some(scope => scope.id === id);
const getDevice = id => devices.get(id);
const allowedScope = (scope, active) => scope === 'all' || scope === active;

class MappingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readStroke(value, device) {
  if (typeof value !== 'string' || value.length > 80) {
    throw new MappingError('stroke', '请用物理键编码填写按键组合');
  }
  const pieces = value.split('+').map(part => part.trim());
  const code = pieces.pop();
  if (!device.codes.includes(code)) {
    throw new MappingError('unknown-key', '该配列没有物理键 ' + code);
  }
  if (pieces.some(part => !MODIFIERS.includes(part)) || new Set(pieces).size !== pieces.length) {
    throw new MappingError('modifiers', '组合中的修饰键无效或重复');
  }
  const canonical = [...MODIFIERS.filter(part => pieces.includes(part)), code].join('+');
  if (device.unavailable.includes(canonical)) {
    throw new MappingError('reserved', '配列保留了组合 ' + canonical);
  }
  return canonical;
}

function createNode() {
  return { entries: [], next: new Map() };
}

function buildIndex(bindings) {
  const root = createNode();
  for (const binding of bindings) {
    let node = root;
    for (const stroke of binding.sequence) {
      if (!node.next.has(stroke)) node.next.set(stroke, createNode());
      node = node.next.get(stroke);
    }
    node.entries.push(binding);
  }
  return root;
}

const isActiveScope = value => hasScope(value) && value !== 'all';

function prepareEvents(events, device) {
  if (!Array.isArray(events) || events.length > 180) {
    throw new MappingError('events', '试按可包含至多 180 个事件');
  }
  let previous = 0;
  return events.map(event => {
    if (!Number.isSafeInteger(event?.time) || event.time < previous || event.time > 86400000) {
      throw new MappingError('event-time', '试按时间须为非递减的毫秒数且在一天内');
    }
    previous = event.time;
    switch (event.type) {
      case 'key':
        if (event.repeat !== undefined && typeof event.repeat !== 'boolean') {
          throw new MappingError('repeat', '重复按键标志须为布尔值');
        }
        return { time: event.time, type: 'key', stroke: readStroke(event.stroke, device), repeat: event.repeat ?? false };
      case 'scope':
        if (!isActiveScope(event.scope)) throw new MappingError('event-scope', '试按需要明确的工作场景');
        return { time: event.time, type: 'scope', scope: event.scope };
      case 'wait':
      case 'cancel':
        return { time: event.time, type: event.type };
      default:
        throw new MappingError('event-type', '试按事件类型不受支持');
    }
  });
}

function activeIndex(profile, scope) {
  return buildIndex(profile.bindings.filter(binding => allowedScope(binding.scope, scope)));
}

function runTrial(profile, selection) {
  const firstScope = selection?.scope;
  if (!isActiveScope(firstScope)) throw new MappingError('initial-scope', '请选择试按起始场景');
  const events = prepareEvents(selection.events, getDevice(profile.device));
  const report = { outcomes: [], pending: null, finalScope: firstScope, clock: 0 };
  let root = activeIndex(profile, firstScope);
  let node = root;
  let remembered = null;
  let path = [];
  let expires = null;

  function clear() {
    node = root;
    remembered = null;
    path = [];
    expires = null;
  }

  function emit(binding, time, reason) {
    report.outcomes.push({
      type: 'action',
      time,
      reason,
      binding: binding.id,
      action: binding.action,
      scope: report.finalScope,
      sequence: binding.sequence,
    });
  }

  function discard(time, reason) {
    if (path.length) {
      report.outcomes.push({ type: 'discard', time, reason, sequence: path, scope: report.finalScope });
    }
  }

  function advance(time) {
    if (expires !== null && expires <= time) {
      if (remembered) emit(remembered, expires, 'timeout');
      else discard(expires, 'timeout');
      clear();
    }
  }

  function processKey(event) {
    if (event.repeat) return;
    const { time, stroke } = event;
    let next = node.next.get(stroke);
    if (!next && path.length) {
      if (remembered) emit(remembered, time, 'different-key');
      else discard(time, 'different-key');
      clear();
      next = root.next.get(stroke);
    }
    if (!next) {
      report.outcomes.push({ type: 'unmatched', time, stroke, scope: report.finalScope });
      return;
    }
    node = next;
    path.push(stroke);
    if (node.entries.length) remembered = node.entries[0];
    if (node.next.size) {
      expires = time + profile.gap;
      return;
    }
    emit(remembered, time, 'complete');
    clear();
  }

  for (const event of events) {
    advance(event.time);
    report.clock = event.time;
    switch (event.type) {
      case 'scope':
        if (event.scope !== report.finalScope) {
          discard(event.time, 'scope');
          report.finalScope = event.scope;
          root = activeIndex(profile, event.scope);
          clear();
        }
        break;
      case 'cancel':
        discard(event.time, 'cancel');
        clear();
        break;
      case 'key':
        processKey(event);
        break;
    }
  }

  if (path.length) {
    report.pending = { sequence: path, expires, action: remembered?.action ?? null };
  }
  return report;
}

// 外部评审练习 007：
// 评审链接只携带团队明确选出的公开动作。公开集合是原正式档案的一个投影；
// 当某个公开动作在原档案中是更长序列的前缀、而延长它的内部绑定没有被选出时，
// 删去内部条件会改变该公开动作的等待/触发行为。这里在发链接之前逐动作判定
// 它能否在精简的公开配置中“独立且如实”地试按。

class ReviewSelectionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReviewSelectionError';
    this.code = code;
    this.details = details;
  }
}

// 试按起始场景只能是三个具体场景；'all' 绑定在每个具体场景中都生效。
const REVIEW_SCOPES = ['write', 'layout', 'present'];

const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function normalizeSelection(ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ReviewSelectionError('selection-empty', '请至少明确选择一个公开快捷动作');
  }
  if (ids.length > 600) {
    throw new ReviewSelectionError('selection-limit', '一条评审链接最多包含 600 个公开动作');
  }
  const normalized = [];
  const seen = new Set();
  for (const candidate of ids) {
    if (typeof candidate !== 'string' || !ID_PATTERN.test(candidate) || candidate.length > 48) {
      throw new ReviewSelectionError('selection-id', '公开动作标识无效：' + String(candidate).slice(0, 48));
    }
    if (seen.has(candidate)) {
      throw new ReviewSelectionError('selection-duplicate', '公开动作被重复选择 ' + candidate);
    }
    seen.add(candidate);
    normalized.push(candidate);
  }
  return normalized;
}

function requireSnapshot(snapshot) {
  const device = getDevice(snapshot?.device);
  if (!device || !Number.isInteger(snapshot?.gap)) {
    throw new ReviewSelectionError('snapshot', '授权版本的档案快照缺少有效的配列或等待时间');
  }
  if (!Array.isArray(snapshot.bindings)) {
    throw new ReviewSelectionError('snapshot', '授权版本的档案快照缺少绑定列表');
  }
  return device;
}

// 按原档案中的绑定顺序返回投影，保证评审三视图与试按索引的条目顺序稳定。
function projectSelection(snapshot, ids) {
  requireSnapshot(snapshot);
  const wanted = normalizeSelection(ids);
  const byId = new Map(snapshot.bindings.map(binding => [binding.id, binding]));
  const missing = wanted.filter(id => !byId.has(id));
  if (missing.length) {
    throw new ReviewSelectionError('selection-missing', '所选动作不属于授权的正式版本：' + missing.join('、'), { missing });
  }
  const chosen = snapshot.bindings.filter(binding => wanted.includes(binding.id));
  return {
    ids: chosen.map(binding => binding.id),
    bindings: structuredClone(chosen),
    profile: { device: snapshot.device, gap: snapshot.gap, bindings: structuredClone(chosen) },
  };
}

function nodeFor(root, sequence) {
  let node = root;
  for (const stroke of sequence) {
    node = node.next.get(stroke);
    if (!node) return null;
  }
  return node;
}

function isStrictPrefix(prefix, sequence) {
  if (sequence.length <= prefix.length) return false;
  return prefix.every((stroke, index) => sequence[index] === stroke);
}

function bindingBrief(binding, scopes) {
  return {
    id: binding.id,
    action: binding.action,
    scope: binding.scope,
    sequence: structuredClone(binding.sequence),
    scopes,
  };
}

function assessBinding(binding, snapshot, selectedIds) {
  const selected = new Set(selectedIds);
  const activeScopes = REVIEW_SCOPES.filter(scope => allowedScope(binding.scope, scope));
  const blockedBy = new Map(); // id -> brief（聚合多个场景）
  const sharedPrefixes = new Map();
  let structurallyChanged = false;
  const blockedScopes = [];

  for (const scope of activeScopes) {
    const originalActive = snapshot.bindings.filter(candidate => allowedScope(candidate.scope, scope));
    const projectedActive = originalActive.filter(candidate => selected.has(candidate.id));
    const originalRoot = buildIndex(originalActive);
    const projectedRoot = buildIndex(projectedActive);
    const originalNode = nodeFor(originalRoot, binding.sequence);
    const projectedNode = nodeFor(projectedRoot, binding.sequence);
    if (!originalNode || !projectedNode) {
      throw new ReviewSelectionError('index', '授权快照无法重建动作 ' + binding.id + ' 的序列索引');
    }

    for (const peer of originalActive) {
      if (peer.id === binding.id) continue;
      if (isStrictPrefix(binding.sequence, peer.sequence)) {
        // 更长的延长序列：它是公开短动作在原档案中需要等待的“内部条件”。
        if (!selected.has(peer.id)) {
          const existing = blockedBy.get(peer.id);
          if (existing) existing.scopes.push(scope);
          else blockedBy.set(peer.id, bindingBrief(peer, [scope]));
        }
      } else if (isStrictPrefix(peer.sequence, binding.sequence)) {
        // 更短的前缀绑定：它的存在会影响超时/换键时的旁支出，但不改变本动作
        // 完整序列在窗口内完成的结果；仅作为共享前缀上下文提供给团队。
        if (!selected.has(peer.id)) {
          const existing = sharedPrefixes.get(peer.id);
          if (existing) existing.scopes.push(scope);
          else sharedPrefixes.set(peer.id, bindingBrief(peer, [scope]));
        }
      }
    }

    const originalHasExtension = originalNode.next.size > 0;
    const projectedHasExtension = projectedNode.next.size > 0;
    if (originalHasExtension && !projectedHasExtension) {
      // 原档案在该动作终点后仍有分支，而投影把延长条件全部删掉了：
      // 精简回放会把“等待后续/超时触发”改成“立即完成”。
      structurallyChanged = true;
      blockedScopes.push(scope);
    }
  }

  return {
    // 结论只取决于投影是否保留了原档案在该动作终点后的等待分支：
    // 只要还有任何所选延长路径存在，精简回放的等待/触发时序就不变。
    independent: !structurallyChanged,
    structurallyChanged,
    blockedScopes,
    // blockedBy 始终列出未选的延长绑定（团队据此调整选择）；
    // 仅当 structurallyChanged 时它们才真正导致回放失真。
    blockedBy: [...blockedBy.values()],
    sharedPrefixes: [...sharedPrefixes.values()],
  };
}

// 与评审界面预填的标准核对脚本：按键间隔落在等待窗口内，完整序列会在最后一键完成。
function canonicalEvents(binding, gap) {
  const step = Math.max(30, Math.min(120, Math.floor(gap / (binding.sequence.length + 1))));
  return binding.sequence.map((stroke, index) => ({ time: index * step, type: 'key', stroke }));
}

function canonicalScope(binding) {
  return binding.scope === 'all' ? 'write' : binding.scope;
}

// 对一次选择给出完整的发前核对报告（团队侧可看到内部绑定细节）。
function analyzeSelection(snapshot, ids) {
  requireSnapshot(snapshot);
  const projection = projectSelection(snapshot, ids);
  const items = projection.bindings.map(binding => {
    const assessment = assessBinding(binding, snapshot, projection.ids);
    const canonical = { scope: canonicalScope(binding), events: canonicalEvents(binding, snapshot.gap) };

    // 用标准脚本做一次差分旁证：原档案与精简投影对该脚本的完整报告应一致；
    // 不一致正是“删去内部条件改变行为”的可观察证据。
    let canonicalMatch = null;
    try {
      const full = runTrial(snapshot, { scope: canonical.scope, events: canonical.events });
      const reduced = runTrial(projection.profile, { scope: canonical.scope, events: canonical.events });
      canonicalMatch = JSON.stringify(full) === JSON.stringify(reduced);
    } catch {
      canonicalMatch = false;
    }

    return {
      id: binding.id,
      action: binding.action,
      scope: binding.scope,
      sequence: binding.sequence,
      independent: assessment.independent,
      canonicalMatch,
      blockedScopes: assessment.blockedScopes,
      blockedBy: assessment.blockedBy,
      sharedPrefixes: assessment.sharedPrefixes,
      canonical,
    };
  });

  return {
    device: snapshot.device,
    gap: snapshot.gap,
    ids: projection.ids,
    profile: projection.profile,
    items,
    counts: {
      total: items.length,
      ready: items.filter(item => item.independent).length,
      blocked: items.filter(item => !item.independent).length,
    },
  };
}

// 工作台内的「外部评审」管理视图：团队在此从固定正式版本中勾选公开动作，
// 发出前看到逐动作的独立性结论，并可复制链接或收回。

async function adminRequest(path, body) {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(payload?.message ?? '评审管理请求失败（' + response.status + '）');
    error.status = response.status;
    error.code = payload?.code;
    error.details = payload?.details;
    throw error;
  }
  return payload;
}

function copyText(text) {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  }
  return Promise.resolve(fallbackCopy(text));
}

function fallbackCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try { document.execCommand('copy'); } catch { /* 剪贴板不可用时用户可手动选择 */ }
  area.remove();
}

async function render(context) {
  const { labels } = context;
  const root = node('section', { id: 'review-admin', 'data-review-admin': '' });
  context.mount.replaceChildren(root);

  const formStatus = node('p', { className: 'muted', 'data-admin-form-status': '', role: 'status' });
  const formError = node('div', {});
  const resultBox = node('div', { 'data-admin-result': '' });
  const grantBody = node('tbody', { 'data-admin-grant-rows': '' });
  const bindingBody = node('tbody', { 'data-admin-binding-rows': '' });

  const profiles = await getProfiles();
  const profileSelect = node('select', { 'aria-label': '评审档案', 'data-admin-profile': '' },
    profiles.map(profile => node('option', { value: profile.id }, profile.label + ' · v' + profile.head)));
  const preferredProfile = profiles.some(profile => profile.id === context.profile?.id) ? context.profile.id : profiles[0]?.id;
  if (preferredProfile) profileSelect.value = preferredProfile;

  const versionSelect = node('select', { 'aria-label': '授权正式版本', 'data-admin-version': '' });
  const titleInput = node('input', {
    type: 'text', maxLength: '80', placeholder: '例如：007 外部动作核对（可选）', 'data-admin-title': '',
  });
  const summary = node('p', { className: 'notice', 'data-admin-summary': '' }, '请先选择档案与版本。');
  const createButton = button('生成只读评审链接', onCreate, 'primary');
  createButton.setAttribute('data-admin-create', '');
  createButton.disabled = true;
  const selectReady = button('只勾选可独立动作', () => setChecks('ready'));
  selectReady.setAttribute('data-admin-select-ready', '');
  const selectAll = button('全选', () => setChecks('all'));
  selectAll.setAttribute('data-admin-select-all', '');
  const clearAll = button('清空', () => setChecks('none'));
  clearAll.setAttribute('data-admin-clear', '');

  let snapshot = null;
  let creating = false;

  function checkedRows() {
    return [...bindingBody.querySelectorAll('tr[data-binding-id]')];
  }

  function checkedIds() {
    return checkedRows()
      .filter(row => row.querySelector('[data-binding-check]').checked)
      .map(row => row.dataset.bindingId);
  }

  function setChecks(mode) {
    for (const row of checkedRows()) {
      const item = row._analysisItem;
      const check = row.querySelector('[data-binding-check]');
      check.checked = mode === 'all' || (mode === 'ready' && item?.independent) || (mode === 'none' ? false : check.checked);
    }
    updateLive();
  }

  function updateLive() {
    if (!snapshot) return;
    const ids = checkedIds();
    createButton.disabled = ids.length === 0 || creating;
    if (!ids.length) {
      summary.textContent = '尚未勾选公开动作；评审链接至少需要一个动作。';
      for (const row of checkedRows()) {
        const badge = row.querySelector('[data-live-ready]');
        badge.className = 'badge badge-neutral';
        badge.setAttribute('data-live-ready', 'none');
        badge.textContent = '未选择';
        row.querySelector('[data-live-detail]').textContent = '';
      }
      return;
    }
    const report = analyzeSelection(snapshot, ids);
    let ready = 0;
    let blocked = 0;
    for (const row of checkedRows()) {
      const item = report.items.find(candidate => candidate.id === row.dataset.bindingId);
      row._analysisItem = item;
      const badge = row.querySelector('[data-live-ready]');
      const detail = row.querySelector('[data-live-detail]');
      if (!item) {
        badge.className = 'badge badge-neutral';
        badge.setAttribute('data-live-ready', 'none');
        badge.textContent = '未选择';
        detail.textContent = '';
        continue;
      }
      if (item.independent) {
        ready++;
        badge.className = 'badge badge-ready';
        badge.setAttribute('data-live-ready', 'ready');
        badge.textContent = '可独立试按';
        badge.title = item.canonicalMatch ? '标准脚本与原档案回放一致' : '结构上保持原行为';
        const contextPeers = [
          ...item.blockedBy.map(peer => '未选延长 ' + peer.id),
          ...item.sharedPrefixes.map(peer => '未选短前缀 ' + peer.id),
        ];
        detail.textContent = contextPeers.length
          ? '共享前缀上下文：' + contextPeers.join('、') + '；所选分支仍保留等待时序'
          : '';
      } else {
        blocked++;
        badge.className = 'badge badge-blocked';
        badge.setAttribute('data-live-ready', 'blocked');
        badge.textContent = '前缀受限';
        badge.title = '删去内部条件会改变行为：' + item.blockedBy.map(peer => peer.id).join('、');
        detail.textContent = '受限原因：需同时公开延长它的内部动作（' +
          item.blockedBy.map(peer => peer.id + ' ' + peer.sequence.join(' ')).join('；') +
          '），或将本动作移出选择';
      }
    }
    summary.replaceChildren();
    summary.append('已选 ' + ids.length + ' 项公开动作 · 可独立如实试按 ' + ready + ' 项 · 前缀受限 ' + blocked + ' 项。');
    if (blocked) {
      summary.append(node('br'), '受限动作仍可进入链接供对方核对列表与组合，但评审页会关闭其试按，不提供失真回放。');
    }
  }

  async function loadVersions() {
    versionSelect.replaceChildren();
    bindingBody.replaceChildren();
    resultBox.replaceChildren();
    snapshot = null;
    updateLive();
    const profileId = profileSelect.value;
    const history = await clientFor(profileId).history();
    for (const record of history) {
      versionSelect.append(node('option', { value: String(record.number) },
        'v' + record.number + ' · ' + localDate(record.timestamp) + ' · ' + record.note));
    }
    if (history.length) {
      versionSelect.value = String(history[0].number);
      await loadVersionBindings();
    }
  }

  async function loadVersionBindings() {
    const profileId = profileSelect.value;
    const version = Number(versionSelect.value);
    const record = await clientFor(profileId).read(version);
    snapshot = record.version.snapshot;
    bindingBody.replaceChildren(...snapshot.bindings.map(binding => {
      const check = node('input', { type: 'checkbox', checked: true, 'data-binding-check': '', 'aria-label': '选择公开动作 ' + binding.id });
      const badge = node('span', { className: 'badge badge-ready', 'data-live-ready': 'ready' }, '可独立试按');
      const detail = node('span', { className: 'live-detail', 'data-live-detail': '' });
      check.addEventListener('change', updateLive);
      const row = node('tr', { 'data-binding-id': binding.id },
        node('td', {}, check),
        node('td', {}, binding.id + ' · ' + labels.action(binding.action)),
        node('td', {}, labels.scope(binding.scope)),
        node('td', {}, keySequence(binding.sequence)),
        node('td', {}, badge, detail),
      );
      return row;
    }));
    updateLive();
  }

  function renderResult(grant) {
    const absolute = location.origin + grant.link;
    const linkInput = node('input', { 'data-admin-link': '', readonly: '', value: absolute, 'aria-label': '评审链接' });
    const copy = button('复制链接', async () => {
      await copyText(linkInput.value);
      formStatus.textContent = '链接已复制：' + absolute;
    });
    copy.setAttribute('data-admin-copy', '');
    const items = node('ul', { className: 'review-item-list' },
      grant.items.map(item => node('li', {},
        node('strong', {}, item.id + ' · ' + labels.action(item.action) + '：'),
        item.independent
          ? node('span', { className: 'badge badge-ready' }, '可独立试按')
          : node('span', { className: 'badge badge-blocked' }, '前缀受限'),
        item.independent ? null : node('span', { className: 'muted' },
          ' 内部延长条件 ' + item.blockedBy.map(peer => peer.id).join('、') + ' 未公开；评审页将拒绝该动作的试按'))),
    );
    resultBox.replaceChildren(
      node('div', { className: 'notice' },
        node('strong', {}, '链接已生成，固定为 ' + grant.profileLabel + ' v' + grant.version + '（令牌仅出现在链接中）')),
      node('label', { className: 'field' }, node('span', {}, '只读评审链接'), linkInput),
      node('div', { className: 'actions' }, copy,
        node('a', { className: 'button-link', href: grant.link, target: '_blank', rel: 'noopener' }, '在新标签打开评审页')),
      node('h3', {}, '发出前独立性核对结果'),
      items,
    );
  }

  async function onCreate() {
    const ids = checkedIds();
    if (!ids.length) return;
    creating = true;
    createButton.disabled = true;
    formError.replaceChildren();
    formStatus.textContent = '正在生成评审链接…';
    try {
      const grant = await adminRequest('/api/review-links', {
        profileId: profileSelect.value,
        version: Number(versionSelect.value),
        title: titleInput.value.trim(),
        bindings: ids,
      });
      renderResult(grant);
      formStatus.textContent = '已生成 ' + grant.bindings.length + ' 个公开动作的评审链接；受限动作不会被失真回放。';
      await loadGrants();
    } catch (error) {
      formStatus.textContent = '';
      reportError(formError, error);
    } finally {
      creating = false;
      createButton.disabled = checkedIds().length === 0;
    }
  }

  async function revoke(grant, revokeButton) {
    revokeButton.disabled = true;
    try {
      await adminRequest('/api/review-links/' + grant.token + '/revoke', {});
      formStatus.textContent = '链接 ' + grant.token.slice(0, 12) + '… 已收回；已打开的评审页会在下次状态查询或操作时被拒绝。';
      await loadGrants();
    } catch (error) {
      revokeButton.disabled = false;
      reportError(formError, error);
    }
  }

  async function loadGrants() {
    const grants = await adminRequest('/api/review-links');
    grantBody.replaceChildren(...grants.map(grant => {
      const openLink = node('a', { className: 'grant-link', href: grant.link, target: '_blank', rel: 'noopener', title: location.origin + grant.link },
        grant.link.replace('/review/', '/review/').slice(0, 46) + '…');
      const copy = button('复制', async () => { await copyText(location.origin + grant.link); });
      const revokeButton = button('收回链接', () => revoke(grant, revokeButton), 'danger');
      revokeButton.setAttribute('data-action', 'revoke');
      const state = grant.revoked
        ? node('span', { className: 'badge badge-revoked' }, '已收回 ' + localDate(grant.revokedAt))
        : node('span', { className: 'badge badge-ready' }, '有效');
      return node('tr', { 'data-grant-token': grant.token, 'data-grant-state': grant.revoked ? 'revoked' : 'active' },
        node('td', {}, grant.title || '未命名评审', node('span', { className: 'muted block' }, grant.profileLabel + ' · 固定 v' + grant.version)),
        node('td', {}, 'v' + grant.version),
        node('td', {}, grant.bindings.length + ' 项 · 独立 ' + grant.readyCount + ' / 受限 ' + grant.blockedCount),
        node('td', {}, state),
        node('td', { className: 'grant-ops' }, node('div', { className: 'grant-link-row' }, openLink, copy),
          grant.revoked ? node('span', { className: 'muted' }, '令牌已失效') : revokeButton),
      );
    }));
  }

  profileSelect.addEventListener('change', () => { void loadVersions(); });
  versionSelect.addEventListener('change', () => { void loadVersionBindings(); });

  root.append(
    heading('外部评审链接', '选出明确的公开动作、场景与物理组合，生成固定版本的只读链接；管理员可随时收回'),
    node('div', { className: 'notice' },
      '评审页只能读取本链接选出的动作；内部绑定、发布说明和其他档案不会随链接暴露。' +
      '若公开动作与未选内部绑定共用前缀、删去内部条件会改变原档案行为，上方会标为「前缀受限」，评审页将关闭其试按。'),
    node('div', { className: 'admin-grid' },
      node('fieldset', { className: 'admin-card' },
        node('legend', { className: 'visually-hidden' }, '创建评审链接'),
        node('div', { className: 'fields admin-fields' },
          field('档案', profileSelect),
          field('正式版本', versionSelect),
          field('评审标题（可选）', titleInput),
        ),
        node('div', { className: 'table-scroll' },
          node('table', {},
            node('thead', {}, node('tr', {},
              ['公开', '动作', '适用场景', '物理组合', '发出前独立性核对'].map(header => node('th', { scope: 'col' }, header)))),
            bindingBody)),
        summary,
        node('div', { className: 'actions' }, selectReady, selectAll, clearAll, createButton),
        formError,
        resultBox,
      ),
      node('fieldset', { className: 'admin-card' },
        node('legend', { className: 'visually-hidden' }, '已发出的评审链接'),
        heading('已发出的链接'),
        node('div', { className: 'table-scroll' },
          node('table', {},
            node('thead', {}, node('tr', {},
              ['评审 / 档案', '版本', '公开动作', '状态', '链接与操作'].map(header => node('th', { scope: 'col' }, header)))),
            grantBody)),
        formStatus,
      ),
    ),
  );

  await loadVersions();
  await loadGrants();
}

var reviewLinks = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render
});
