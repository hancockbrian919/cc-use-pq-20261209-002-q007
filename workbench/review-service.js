import { describeAction, describeScope, getDevice } from '../mapping/devices.js';
import { runTrial } from '../mapping/trial.js';
import { MappingError } from '../mapping/bindings.js';
import {
  ReviewSelectionError,
  analyzeSelection,
  publicReadiness,
  REVIEW_SCOPES,
} from '../mapping/review.js';
import { WorkbenchError } from './ledger.js';

// 评审领域服务：
// - 团队侧（本机工作台的正常授权操作）：分析选择、创建/列出/收回链接；
// - 外部评审侧（仅凭不可猜测的令牌）：读取脱敏配置、对可独立动作试按、下载公开包。
// 评审侧永远只访问令牌所固定的那一个档案正式版本，不提供档案目录、历史或发布说明。

function selectionError(error) {
  if (error instanceof ReviewSelectionError) {
    throw new WorkbenchError(400, error.code, error.message, error.details);
  }
  throw error;
}

function requireProfileId(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]*$/.test(value)) {
    throw new WorkbenchError(400, 'profile', '请选择有效的工作档案');
  }
  return value;
}

function positiveVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkbenchError(400, 'version', '版本须为正整数');
  }
  return value;
}

function optionalTitle(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new WorkbenchError(400, 'title', '评审标题须为文本');
  const title = value.trim();
  if (!title || title.length > 80) throw new WorkbenchError(400, 'title', '评审标题需为 1 到 80 个字符');
  return title;
}

export class ReviewService {
  constructor(ledger, store, clock = () => new Date()) {
    this.ledger = ledger;
    this.store = store;
    this.clock = clock;
  }

  #link(token) {
    return '/review/' + token;
  }

  #analysis(profileId, version, bindings) {
    // ledger.get 对未知档案/版本抛出带 404 的 WorkbenchError。
    const record = this.ledger.get(profileId, version);
    try {
      return { record, analysis: analyzeSelection(record.version.snapshot, bindings) };
    } catch (error) {
      selectionError(error);
    }
  }

  #adminReport(record, analysis) {
    return {
      profileId: record.id,
      profileLabel: record.label,
      version: record.version.number,
      published: record.version.timestamp,
      device: analysis.device,
      gap: analysis.gap,
      counts: analysis.counts,
      // 团队侧报告保留内部绑定细节，用于发链接前决定如何选择。
      items: analysis.items,
    };
  }

  #grantView(grant, record, analysis) {
    return {
      token: grant.token,
      link: this.#link(grant.token),
      title: grant.title,
      profileId: grant.profileId,
      profileLabel: record?.label ?? grant.profileId,
      version: grant.version,
      published: record?.version?.timestamp ?? null,
      bindings: grant.bindings,
      createdAt: grant.createdAt,
      revoked: grant.revoked,
      revokedAt: grant.revokedAt,
      revision: grant.revision,
      readyCount: analysis ? analysis.counts.ready : grant.bindings.length,
      blockedCount: analysis ? analysis.counts.blocked : 0,
      items: analysis ? analysis.items : undefined,
    };
  }

  // ---- 团队/管理员侧 ----

  analyze(input) {
    const profileId = requireProfileId(input?.profileId);
    const version = positiveVersion(input?.version);
    const { record, analysis } = this.#analysis(profileId, version, input?.bindings);
    return this.#adminReport(record, analysis);
  }

  async createGrant(input) {
    const profileId = requireProfileId(input?.profileId);
    const version = positiveVersion(input?.version);
    const title = optionalTitle(input?.title);
    const { record, analysis } = this.#analysis(profileId, version, input?.bindings);
    const grant = await this.store.create({
      profileId,
      version,
      title,
      bindings: analysis.ids,
      createdAt: this.clock().toISOString(),
    });
    return this.#grantView(grant, record, analysis);
  }

  listGrants() {
    return this.store.list().map(grant => {
      try {
        const record = this.ledger.get(grant.profileId, grant.version);
        const analysis = analyzeSelection(record.version.snapshot, grant.bindings);
        return this.#grantView(grant, record, analysis);
      } catch {
        return this.#grantView(grant, null, null);
      }
    });
  }

  async revokeGrant(token) {
    const grant = await this.store.revoke(token, this.clock().toISOString());
    if (!grant) throw new WorkbenchError(404, 'review-not-found', '评审链接不存在');
    let record = null;
    let analysis = null;
    try {
      record = this.ledger.get(grant.profileId, grant.version);
      analysis = analyzeSelection(record.version.snapshot, grant.bindings);
    } catch {
      // 收回本身不依赖档案仍可读。
    }
    return this.#grantView(grant, record, analysis);
  }

  // ---- 外部评审侧（令牌即授权） ----

  #activeGrant(token) {
    const grant = this.store.get(token);
    if (!grant) throw new WorkbenchError(404, 'review-not-found', '评审链接不存在或已失效');
    if (grant.revoked) {
      throw new WorkbenchError(403, 'review-revoked', '评审链接已被管理员收回，配置查询、试按和下载均已拒绝');
    }
    return grant;
  }

  config(token) {
    const grant = this.#activeGrant(token);
    const record = this.ledger.get(grant.profileId, grant.version);
    let analysis;
    try {
      analysis = analyzeSelection(record.version.snapshot, grant.bindings);
    } catch (error) {
      selectionError(error);
    }

    const labels = { actions: {}, scopes: { all: describeScope('all') } };
    for (const scope of REVIEW_SCOPES) labels.scopes[scope] = describeScope(scope);
    for (const item of analysis.items) labels.actions[item.action] = describeAction(item.action);

    const bindings = analysis.items.map(item => {
      const readiness = publicReadiness(item);
      return {
        id: item.id,
        action: item.action,
        actionLabel: describeAction(item.action),
        scope: item.scope,
        scopeLabel: describeScope(item.scope),
        sequence: item.sequence,
        independent: item.independent,
        status: readiness.status,
        message: readiness.message,
        canonical: readiness.canonical ?? null,
      };
    });

    const device = getDevice(analysis.device);
    return {
      kind: 'review-config',
      revision: grant.revision,
      title: grant.title,
      profile: { id: record.id, label: record.label },
      version: record.version.number,
      published: record.version.timestamp,
      device: { id: analysis.device, label: device?.label ?? analysis.device },
      gap: analysis.gap,
      scopes: REVIEW_SCOPES.map(id => ({ id, label: describeScope(id) })),
      labels,
      bindings,
    };
  }

  status(token) {
    this.#activeGrant(token);
    return { kind: 'review-status', active: true };
  }

  trial(token, body) {
    const grant = this.#activeGrant(token);
    const bindingId = body?.binding;
    if (typeof bindingId !== 'string' || !bindingId) {
      throw new WorkbenchError(400, 'review-binding', '请选择要核对的公开动作');
    }
    const record = this.ledger.get(grant.profileId, grant.version);
    let analysis;
    try {
      analysis = analyzeSelection(record.version.snapshot, grant.bindings);
    } catch (error) {
      selectionError(error);
    }
    const item = analysis.items.find(candidate => candidate.id === bindingId);
    if (!item) {
      throw new WorkbenchError(404, 'review-binding', '该动作不在此评审链接的公开范围内');
    }
    if (!item.independent) {
      // 不运行精简回放：返回准确的拒绝，而不是看似成功的错误结果。
      throw new WorkbenchError(
        422,
        'review-not-independent',
        '该动作与未公开的内部组合共用前缀条件，删去内部条件会改变它在原档案中的行为；此链接不提供该动作的试按回放',
        { binding: bindingId },
      );
    }
    try {
      const report = runTrial(analysis.profile, body);
      return {
        kind: 'review-trial',
        review: { binding: item.id, version: grant.version, independent: true },
        ...report,
      };
    } catch (error) {
      if (error instanceof MappingError) throw new WorkbenchError(422, error.code, error.message);
      throw error;
    }
  }

  export(token) {
    const grant = this.#activeGrant(token);
    const record = this.ledger.get(grant.profileId, grant.version);
    let analysis;
    try {
      analysis = analyzeSelection(record.version.snapshot, grant.bindings);
    } catch (error) {
      selectionError(error);
    }
    // 评审下载包只含公开投影：无发布说明、无历史、无未选绑定、无其他档案。
    return {
      schema: 1,
      kind: 'review-public',
      id: record.id,
      profileLabel: record.label,
      version: record.version.number,
      published: record.version.timestamp,
      review: {
        title: grant.title,
        profileId: record.id,
        profileLabel: record.label,
        version: record.version.number,
        published: record.version.timestamp,
        exportedAt: this.clock().toISOString(),
      },
      device: analysis.device,
      gap: analysis.gap,
      bindings: analysis.profile.bindings,
    };
  }
}
