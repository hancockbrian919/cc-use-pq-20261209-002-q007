import { button, field, heading, keySequence, localDate, node, reportError } from './dom.js';
import { clientFor, getProfiles } from './client.js';
import { analyzeSelection } from '../mapping/review.js';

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

function readinessBadge(item) {
  if (item.independent) {
    return node('span', { className: 'badge badge-ready', 'data-live-ready': 'ready' }, '可独立试按');
  }
  const names = item.blockedBy.map(peer => peer.id + '（' + peer.sequence.join(' ') + '）').join('、');
  return node('span', {
    className: 'badge badge-blocked',
    'data-live-ready': 'blocked',
    title: '删去未选内部条件会改变该动作在原档案中的行为：' + names,
  }, '前缀受限');
}

export async function render(context) {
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
