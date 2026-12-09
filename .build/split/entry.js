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
  editor: () => import('./editor-ba82e3a2.js'),
  trial: () => import('./trial-view-eb6774bb.js'),
  'review-links': () => import('./review-links-29ea9cd1.js'),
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

export { button as b, clientFor as c, field as f, getProfiles as g, heading as h, keySequence as k, localDate as l, node as n, reportError as r, select as s, table as t };
