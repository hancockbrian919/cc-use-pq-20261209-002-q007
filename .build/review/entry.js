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

// 外部评审页入口：只与 /api/review/<token> 对话。初始包保持精简，
// 试按组件在首次核对时才按需动态加载（见 openTrial 中的 import()）。

const tokenMatch = location.pathname.match(/^\/review\/([A-Za-z0-9_-]{8,128})/);
const token = tokenMatch?.[1] ?? null;
const view = document.querySelector('#review-view');
const statusLine = document.querySelector('#review-status');

class ReviewRevokedError extends Error {}
class ReviewLockedError extends Error {}

const session = {
  token,
  controller: new AbortController(),
  locked: false,
  pollTimer: null,

  async request(operation, options = {}) {
    if (this.locked) throw new ReviewLockedError();
    const response = await fetch('/api/review/' + encodeURIComponent(this.token) + operation, {
      signal: this.controller.signal,
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (response.status === 403 && payload?.code === 'review-revoked') {
      this.lock(payload.message);
      throw new ReviewRevokedError(payload.message ?? '评审链接已收回');
    }
    if (!response.ok) {
      const error = new Error(payload?.message ?? '评审请求失败（' + response.status + '）');
      error.status = response.status;
      error.code = payload?.code;
      error.details = payload?.details;
      throw error;
    }
    return payload;
  },

  lock(message) {
    if (this.locked) return;
    this.locked = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.controller.abort();
    renderRevoked(message);
  },
};

function renderRevoked(message) {
  view.dataset.state = 'revoked';
  statusLine.textContent = '';
  view.replaceChildren(
    node('div', { className: 'notice error review-revoked', role: 'alert', 'data-review-revoked': '' },
      node('h2', {}, '评审链接已被收回'),
      node('p', {}, message ?? '管理员已收回此评审链接，之后的配置查询、试按和下载均已被拒绝。'),
      node('p', { className: 'muted' }, '已经打开的页面也不会再返回新的评审结果；如需核对，请联系团队重新发送有效链接。')),
  );
}

function renderFatal(message) {
  view.dataset.state = 'error';
  view.replaceChildren(
    node('div', { className: 'notice error', role: 'alert' },
      node('h2', {}, '评审页面无法载入'),
      node('p', {}, message)),
  );
}

function badgeFor(binding) {
  if (binding.independent) {
    return node('span', { className: 'badge badge-ready', 'data-readiness': 'ready', title: binding.message }, '可独立如实试按');
  }
  return node('span', {
    className: 'badge badge-blocked',
    'data-readiness': 'blocked',
    title: binding.message,
  }, '前缀受限 · 不可独立回放');
}

async function openTrial(config, binding, slot) {
  slot.replaceChildren(node('p', { className: 'muted' }, '正在载入试按组件…'));
  try {
    const { renderReviewTrial } = await import('./review-trial-f6e77fc5.js');
    if (session.locked) return;
    await renderReviewTrial({ slot, session, config, binding });
  } catch (error) {
    if (session.locked) return;
    slot.replaceChildren(node('div', { className: 'notice error', role: 'alert' }, error.message));
  }
}

async function downloadPackage(config, trigger) {
  trigger.disabled = true;
  try {
    const response = await fetch('/api/review/' + encodeURIComponent(token) + '/export', {
      signal: session.controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (response.status === 403 && payload?.code === 'review-revoked') {
      session.lock(payload.message);
      return;
    }
    if (!response.ok) throw new Error(payload?.message ?? '评审下载被拒绝');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'review-' + config.profile.id + '-v' + config.version + '.json';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch (error) {
    if (session.locked || error.name === 'AbortError') return;
    statusLine.textContent = '';
    view.prepend(node('div', { className: 'notice error', role: 'alert' }, '下载失败：' + error.message));
  } finally {
    trigger.disabled = false;
  }
}

function renderConfig(config) {
  const slot = node('div', { id: 'review-trial-slot' });
  const download = button('下载评审 JSON', () => downloadPackage(config, download), 'button-link');
  download.setAttribute('data-action', 'download-review');

  const rows = config.bindings.map(binding => {
    const verifyCell = binding.independent
      ? button('试按核对', () => openTrial(config, binding, slot), 'primary')
      : button('不可试按', () => {}, '');
    if (binding.independent) {
      verifyCell.setAttribute('data-action', 'verify-binding');
      verifyCell.setAttribute('data-binding-id', binding.id);
    } else {
      verifyCell.disabled = true;
      verifyCell.setAttribute('data-action', 'verify-blocked');
      verifyCell.setAttribute('data-binding-id', binding.id);
      verifyCell.title = binding.message;
    }
    return [
      node('span', { 'data-binding-action': binding.id }, binding.actionLabel),
      binding.scopeLabel,
      keySequence(binding.sequence),
      badgeFor(binding),
      verifyCell,
    ];
  });

  const actionTable = table(['公开动作', '适用场景', '物理组合', '发出前独立性核对', '核对'], rows);
  actionTable.querySelectorAll('tbody tr').forEach((rowElement, index) => {
    rowElement.setAttribute('data-binding-id', config.bindings[index].id);
  });

  view.replaceChildren(
    heading(
      config.title || '公开快捷动作评审',
      '档案：' + config.profile.label + ' · 授权正式版本 v' + config.version +
        ' · 配列：' + config.device.label + ' · 组合等待 ' + config.gap + ' ms',
    ),
    node('div', { className: 'notice' },
      '本页仅包含团队明确选出的公开动作、适用场景与物理组合；链接固定于该正式版本，团队后续发布不会替换本链接的版本。' +
      '标记为「前缀受限」的动作与未公开内部绑定共用前缀，精简回放会失真，因此不提供试按。'),
    node('div', { className: 'actions' }, download),
    actionTable,
    slot,
  );
}

async function pollStatus() {
  try {
    await session.request('/status');
  } catch (error) {
    // ReviewRevokedError 已由 session.lock 渲染收回面板；其余网络抖动忽略。
  }
}

async function boot() {
  if (!token) {
    renderFatal('链接地址缺少有效的评审令牌。');
    return;
  }
  view.dataset.state = 'loading';
  view.replaceChildren(node('p', { className: 'muted' }, '正在载入获准的评审配置…'));
  try {
    const config = await session.request('');
    renderConfig(config);
    view.dataset.state = 'ready';
    performance.mark('review:config-ready');
    session.pollTimer = setInterval(pollStatus, 1000);
  } catch (error) {
    if (error instanceof ReviewRevokedError) return;
    renderFatal(error.message || '评审配置无法载入');
  }
}

boot();

export { button as b, field as f, heading as h, keySequence as k, node as n, reportError as r, select as s, table as t };
