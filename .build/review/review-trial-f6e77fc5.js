import { s as select, n as node, b as button, r as reportError, h as heading, f as field, k as keySequence, t as table } from './entry.js';

// 外部评审的单动作核对面板。所有请求都走评审令牌接口；
// 能进入这里的动作都已在配置中标记为 independent，回放与原档案一致。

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

function eventText(event) {
  if (event.type === 'key') return event.time + ' ' + event.stroke;
  if (event.type === 'scope') return event.time + ' @' + event.scope;
  return event.time + ' ' + event.type;
}

function outcomeCells(entry, labels) {
  const strokes = entry.sequence ?? [entry.stroke];
  const actionCell = entry.type === 'action'
    ? node('span', { 'data-outcome-action': entry.action }, labels.action(entry.action))
    : entry.type === 'discard'
      ? '取消待定序列'
      : '无匹配';
  return [
    entry.time + ' ms',
    labels.scope(entry.scope),
    keySequence(strokes),
    actionCell,
    reasons[entry.reason] ?? '',
  ];
}

function showReport(report, labels, bindingLabel) {
  const pending = report.pending;
  return node('section', { 'aria-label': '试按结果', 'data-review-report': '' },
    heading('核对结果 · ' + bindingLabel, '结束场景 ' + labels.scope(report.finalScope) + ' · 时钟 ' + report.clock + ' ms'),
    report.outcomes.length
      ? table(['时间', '场景', '组合', '动作', '原因'], report.outcomes.map(entry => outcomeCells(entry, labels)))
      : node('p', { className: 'notice' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', keySequence(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  );
}

async function renderReviewTrial({ slot, session, config, binding }) {
  const labels = {
    action: id => config.labels.actions[id] ?? id,
    scope: id => config.labels.scopes[id] ?? id,
  };
  const initialScope = binding.canonical?.scope ?? (binding.scope === 'all' ? 'write' : binding.scope);
  const scope = select('起始场景', config.scopes, initialScope);
  const input = node('textarea', { 'aria-label': '试按序列', rows: 6, maxLength: 16000 });
  const fillCanonical = () => {
    input.value = (binding.canonical?.events ?? []).map(eventText).join('\n');
  };
  fillCanonical();
  const result = node('div', { id: 'review-trial-result', role: 'status', 'aria-live': 'polite' });
  const launch = button('回放核对', play, 'primary');
  launch.setAttribute('data-action', 'review-play');
  const reset = button('填入标准核对序列', fillCanonical);
  let revision = 0;

  function invalidate() {
    revision++;
    result.replaceChildren();
  }

  async function play() {
    const requestRevision = ++revision;
    launch.disabled = true;
    result.replaceChildren();
    try {
      const body = { binding: binding.id, scope: scope.value, events: parseEvents(input.value) };
      const report = await session.request('/trial', { body });
      if (session.locked || requestRevision !== revision) return;
      result.replaceChildren(showReport(report, labels, binding.actionLabel));
    } catch (error) {
      if (session.locked) return;
      if (requestRevision === revision) reportError(result, error);
    } finally {
      launch.disabled = false;
    }
  }

  scope.addEventListener('change', invalidate);
  input.addEventListener('input', invalidate);

  slot.replaceChildren(
    heading('试按核对 · ' + binding.actionLabel, '场景：' + binding.scopeLabel + ' · 物理组合：' +
      binding.sequence.join(' ')),
    node('div', { className: 'fields' }, field('起始场景', scope), reset),
    field('试按事件', input),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件；已按该动作的物理组合预填标准序列，间隔小于组合等待窗口。'),
    node('div', { className: 'actions' }, launch),
    result,
  );
}

export { renderReviewTrial };
