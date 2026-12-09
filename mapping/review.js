import { buildIndex } from './bindings.js';
import { runTrial } from './trial.js';
import { allowedScope, getDevice } from './devices.js';

// 外部评审练习 007：
// 评审链接只携带团队明确选出的公开动作。公开集合是原正式档案的一个投影；
// 当某个公开动作在原档案中是更长序列的前缀、而延长它的内部绑定没有被选出时，
// 删去内部条件会改变该公开动作的等待/触发行为。这里在发链接之前逐动作判定
// 它能否在精简的公开配置中“独立且如实”地试按。

export class ReviewSelectionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReviewSelectionError';
    this.code = code;
    this.details = details;
  }
}

// 试按起始场景只能是三个具体场景；'all' 绑定在每个具体场景中都生效。
export const REVIEW_SCOPES = ['write', 'layout', 'present'];

const ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function normalizeSelection(ids) {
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
export function projectSelection(snapshot, ids) {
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
export function canonicalEvents(binding, gap) {
  const step = Math.max(30, Math.min(120, Math.floor(gap / (binding.sequence.length + 1))));
  return binding.sequence.map((stroke, index) => ({ time: index * step, type: 'key', stroke }));
}

export function canonicalScope(binding) {
  return binding.scope === 'all' ? 'write' : binding.scope;
}

// 对一次选择给出完整的发前核对报告（团队侧可看到内部绑定细节）。
export function analyzeSelection(snapshot, ids) {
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

// 面向外部评审页的脱敏结论：绝不携带未选内部绑定的标识、动作或组合。
export function publicReadiness(item) {
  if (item.independent) {
    return {
      id: item.id,
      independent: true,
      status: 'ready',
      message: '该动作的完整组合在公开配置中保持与授权正式版本一致的触发行为，可独立如实试按。',
      canonical: item.canonical,
    };
  }
  return {
    id: item.id,
    independent: false,
    status: 'prefix-blocked',
    message: '该公开动作在原正式档案中是更长序列的前缀，与未公开的内部绑定共用前缀条件；' +
      '只保留公开动作会让它在按下时立即完成，而原档案需要等待后续组合或超时。' +
      '为避免给出看似成功却不准确的回放，本链接关闭该动作的试按，请团队调整公开选择后重新发出链接。',
  };
}

export function scopeLabelMap() {
  return Object.fromEntries(REVIEW_SCOPES.map(id => [id, id === 'write' ? '撰写' : id === 'layout' ? '排版' : '演示']));
}
