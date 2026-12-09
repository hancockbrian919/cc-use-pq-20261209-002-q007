import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

// 评审授权（链接）的持久化存储。与档案账本一样使用临时文件 + 原子改名，
// 所有写操作串行化；撤回状态会落盘，重启后仍然生效。

export function newReviewToken() {
  return 'rvl_' + randomBytes(24).toString('base64url');
}

function emptyState() {
  return { schema: 1, grants: [] };
}

function validGrant(grant) {
  return grant &&
    typeof grant.token === 'string' && /^rvl_[A-Za-z0-9_-]{32,}$/.test(grant.token) &&
    typeof grant.profileId === 'string' && /^[a-z][a-z0-9-]*$/.test(grant.profileId) &&
    Number.isSafeInteger(grant.version) && grant.version >= 1 &&
    Array.isArray(grant.bindings) && grant.bindings.every(id => typeof id === 'string') &&
    typeof grant.createdAt === 'string' && Number.isFinite(Date.parse(grant.createdAt)) &&
    typeof grant.revoked === 'boolean' && Number.isSafeInteger(grant.revision) && grant.revision >= 1;
}

function validateState(data) {
  if (data?.schema !== 1 || !Array.isArray(data.grants) || !data.grants.every(validGrant)) {
    throw new Error('评审链接数据不可读取或版本不受支持');
  }
  const tokens = new Set();
  for (const grant of data.grants) {
    if (tokens.has(grant.token)) throw new Error('评审链接数据含重复令牌');
    tokens.add(grant.token);
    if (grant.revoked && (typeof grant.revokedAt !== 'string' || !Number.isFinite(Date.parse(grant.revokedAt)))) {
      throw new Error('已收回的评审链接缺少收回时间');
    }
  }
}

export async function persistReviewStore(path, state) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

const copy = value => structuredClone(value);

export class ReviewStore {
  #state;
  #queue = Promise.resolve();

  constructor(state, save) {
    this.#state = state;
    this.save = save;
  }

  static async open(path, persist = persistReviewStore) {
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
      validateState(data);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      data = emptyState();
      await persist(path, data);
    }
    return new ReviewStore(data, state => persist(path, state));
  }

  list() {
    return copy(this.#state.grants);
  }

  get(token) {
    const grant = this.#state.grants.find(item => item.token === token);
    return grant ? copy(grant) : null;
  }

  create(input) {
    const grant = {
      token: newReviewToken(),
      profileId: input.profileId,
      version: input.version,
      title: input.title ?? null,
      bindings: [...input.bindings],
      createdAt: input.createdAt,
      revoked: false,
      revokedAt: null,
      revision: 1,
    };
    const operation = this.#queue.then(async () => {
      const state = copy(this.#state);
      state.grants.push(grant);
      await this.save(state);
      this.#state = state;
      return copy(grant);
    });
    this.#queue = operation.catch(() => {});
    return operation;
  }

  revoke(token, revokedAt) {
    const operation = this.#queue.then(async () => {
      const state = copy(this.#state);
      const grant = state.grants.find(item => item.token === token);
      if (!grant) return null;
      if (!grant.revoked) {
        grant.revoked = true;
        grant.revokedAt = revokedAt;
        grant.revision += 1;
        await this.save(state);
        this.#state = state;
      }
      return copy(grant);
    });
    this.#queue = operation.catch(() => {});
    return operation;
  }
}
