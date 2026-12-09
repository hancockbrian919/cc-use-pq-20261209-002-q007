import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRelease, openRelease } from '../release/bundles.js';
import { Ledger } from '../workbench/ledger.js';
import { Studio } from '../workbench/service.js';
import { ReviewStore } from '../workbench/review-store.js';
import { ReviewService } from '../workbench/review-service.js';
import { close, createWorkbench, listen } from '../workbench/http.js';
import { analyzeSelection } from '../mapping/review.js';
import { runTrial } from '../mapping/trial.js';
import { initialProfiles } from '../workbench/fixtures.js';

async function start(t) {
  const directory = await mkdtemp(join(tmpdir(), 'review-http-'));
  const releasePath = join(directory, 'release');
  const manifest = await buildRelease(releasePath);
  const release = await openRelease(releasePath);
  const ledger = await Ledger.open(join(directory, 'ledger.json'));
  const reviews = await ReviewStore.open(join(directory, 'review-links.json'));
  const service = new ReviewService(ledger, reviews);
  const unexpected = [];
  const server = await createWorkbench(new Studio(ledger), release, { error: error => unexpected.push(error) }, service);
  const origin = await listen(server, 0);
  t.after(async () => {
    await close(server);
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(unexpected, []);
  });
  return { origin, manifest, service, ledger, directory };
}

function post(origin, path, payload) {
  return fetch(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
}

function reviewUrl(origin, token, operation = '') {
  return origin + '/api/review/' + token + operation;
}

test('前缀分析区分可独立动作与被内部延长条件改变的公开短动作', () => {
  const snapshot = structuredClone(initialProfiles[0].profile);
  const notesOnly = analyzeSelection(snapshot, ['notes']);
  const notes = notesOnly.items[0];
  assert.equal(notes.independent, false);
  assert.equal(notes.canonicalMatch, false);
  assert.deepEqual(notes.blockedBy.map(item => item.id), ['heading']);
  assert.deepEqual(notes.blockedBy[0].sequence, ['Control+KeyK', 'KeyT']);

  const layoutOnly = analyzeSelection(snapshot, ['layout']);
  assert.deepEqual(layoutOnly.items[0].blockedBy.map(item => item.id), ['grid']);

  const family = analyzeSelection(snapshot, ['notes', 'heading']);
  assert.deepEqual(family.items.map(item => [item.id, item.independent]), [['notes', true], ['heading', true]]);
  assert.ok(family.items.every(item => item.canonicalMatch));

  const longOnly = analyzeSelection(snapshot, ['heading']);
  assert.equal(longOnly.items[0].independent, true);
  assert.deepEqual(longOnly.items[0].sharedPrefixes.map(item => item.id), ['notes']);

  const standalone = analyzeSelection(snapshot, ['open']);
  assert.equal(standalone.items[0].independent, true);
  assert.equal(standalone.items[0].blockedBy.length, 0);

  assert.throws(() => analyzeSelection(snapshot, []), error => error.code === 'selection-empty');
  assert.throws(() => analyzeSelection(snapshot, ['nope']), error => error.code === 'selection-missing');
  assert.throws(() => analyzeSelection(snapshot, ['notes', 'notes']), error => error.code === 'selection-duplicate');
});

test('评审链接创建后只暴露所选公开动作，且团队报告保留内部前缀细节', async t => {
  const { origin } = await start(t);
  const created = await post(origin, '/api/review-links', {
    profileId: 'studio', version: 1, title: '007 核对', bindings: ['open', 'notes'],
  });
  assert.equal(created.status, 201);
  const grant = await created.json();
  assert.match(grant.token, /^rvl_[A-Za-z0-9_-]{32,}$/);
  assert.equal(grant.link, '/review/' + grant.token);
  assert.equal(grant.version, 1);
  assert.equal(grant.readyCount, 1);
  assert.equal(grant.blockedCount, 1);
  assert.equal(grant.items.length, 2);
  const notesReport = grant.items.find(item => item.id === 'notes');
  assert.deepEqual(notesReport.blockedBy.map(item => item.id), ['heading']);

  const configResponse = await fetch(reviewUrl(origin, grant.token));
  assert.equal(configResponse.status, 200);
  assert.equal(configResponse.headers.get('cache-control'), 'no-store');
  const config = await configResponse.json();
  assert.equal(config.kind, 'review-config');
  assert.equal(config.title, '007 核对');
  assert.equal(config.version, 1);
  assert.deepEqual(config.bindings.map(item => item.id), ['open', 'notes']);
  assert.equal(config.bindings.find(item => item.id === 'open').independent, true);
  const notesConfig = config.bindings.find(item => item.id === 'notes');
  assert.equal(notesConfig.independent, false);
  assert.equal(notesConfig.status, 'prefix-blocked');
  // 脱敏结论不得携带任何未选内部绑定的标识或组合。
  const serialized = JSON.stringify(config);
  assert.ok(!serialized.includes('heading'));
  assert.ok(!serialized.includes('grid'));
  assert.ok(!serialized.includes('初始档案'));
  assert.ok(!/"note"\s*:/.test(serialized), '发布说明字段不得出现在评审配置中');
  assert.ok(config.labels.actions['open-draft'] === '打开草稿');
  assert.deepEqual(config.scopes.map(scope => scope.id), ['write', 'layout', 'present']);

  const page = await fetch(origin + grant.link);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /\/bundles\/review\/entry\.js/);
  assert.match(html, /noindex/);
});

test('可独立动作的评审试按与原版本一致；受限动作被拒绝而不是回放失真结果', async t => {
  const { origin, ledger } = await start(t);
  const grant = await (await post(origin, '/api/review-links', {
    profileId: 'studio', version: 1, bindings: ['open', 'notes'],
  })).json();

  const trialPath = '/api/review/' + grant.token + '/trial';
  const openTrial = await post(origin, trialPath, {
    binding: 'open', scope: 'write',
    events: [{ time: 0, type: 'key', stroke: 'Control+KeyO' }],
  });
  assert.equal(openTrial.status, 200);
  const openReport = await openTrial.json();
  assert.equal(openReport.review.binding, 'open');
  assert.deepEqual(openReport.outcomes.map(outcome => [outcome.action, outcome.reason]), [['open-draft', 'complete']]);
  const originalOpen = await ledger.get('studio', 1);
  const fullOpen = runTrial(originalOpen.version.snapshot, {
    scope: 'write', events: [{ time: 0, type: 'key', stroke: 'Control+KeyO' }],
  });
  assert.deepEqual(openReport.outcomes, fullOpen.outcomes);

  const blocked = await post(origin, trialPath, {
    binding: 'notes', scope: 'write',
    events: [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 700, type: 'wait' }],
  });
  assert.equal(blocked.status, 422);
  const blockedPayload = await blocked.json();
  assert.equal(blockedPayload.code, 'review-not-independent');
  assert.ok(!blockedPayload.message.includes('heading'));

  const noBinding = await post(origin, trialPath, { scope: 'write', events: [] });
  assert.equal(noBinding.status, 400);
  assert.equal((await noBinding.json()).code, 'review-binding');
  const unknownBinding = await post(origin, trialPath, { binding: 'heading', scope: 'write', events: [] });
  assert.equal(unknownBinding.status, 404);
});

test('评审下载只含公开投影；不存在的令牌返回 404', async t => {
  const { origin } = await start(t);
  const grant = await (await post(origin, '/api/review-links', {
    profileId: 'portable', version: 1, bindings: ['next', 'stop'],
  })).json();
  const file = await fetch(reviewUrl(origin, grant.token) + '/export');
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition'), /attachment; filename="review-portable-v1\.json"/);
  const record = await file.json();
  assert.equal(record.kind, 'review-public');
  assert.deepEqual(record.bindings.map(binding => binding.id), ['next', 'stop']);
  assert.equal(record.review.version, 1);
  assert.ok(!JSON.stringify(record).includes('save-draft'));

  const missing = await fetch(reviewUrl(origin, 'rvl_' + 'a'.repeat(43)));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'review-not-found');
});

test('收回链接后配置、状态、试按与下载全部拒绝，且收回持久化', async t => {
  const { origin, directory } = await start(t);
  const grant = await (await post(origin, '/api/review-links', {
    profileId: 'studio', version: 1, bindings: ['open'],
  })).json();

  const revoke = await post(origin, '/api/review-links/' + grant.token + '/revoke', {});
  assert.equal(revoke.status, 200);
  const revokedGrant = await revoke.json();
  assert.equal(revokedGrant.revoked, true);
  assert.ok(revokedGrant.revokedAt);

  for (const [method, path, payload] of [
    ['GET', reviewUrl(origin, grant.token), null],
    ['GET', reviewUrl(origin, grant.token, '/status'), null],
    ['GET', reviewUrl(origin, grant.token, '/export'), null],
    ['POST', reviewUrl(origin, grant.token, '/trial'), { binding: 'open', scope: 'write', events: [] }],
  ]) {
    const response = await fetch(path, method === 'POST'
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
      : {});
    assert.equal(response.status, 403, path);
    assert.equal((await response.json()).code, 'review-revoked', path);
  }

  const list = await (await fetch(origin + '/api/review-links')).json();
  assert.equal(list[0].revoked, true);

  // 重新打开存储：收回状态仍然存在。
  const reopened = await ReviewStore.open(join(directory, 'review-links.json'));
  assert.equal(reopened.get(grant.token).revoked, true);
});

test('链接固定创建时的正式版本，团队发布新版本不会移动原链接', async t => {
  const { origin } = await start(t);
  const grant = await (await post(origin, '/api/review-links', {
    profileId: 'studio', version: 1, bindings: ['heading'],
  })).json();
  const initial = await fetch(origin + '/api/profiles/studio').then(r => r.json());
  const draft = structuredClone(initial.version.snapshot);
  draft.bindings.find(binding => binding.id === 'heading').sequence[1] = 'KeyY';
  const published = await post(origin, '/api/profiles/studio/publish', {
    base: 1, draft, note: '评审链接固定性测试',
  });
  assert.equal(published.status, 201);
  assert.equal((await published.json()).version.number, 2);

  const config = await fetch(reviewUrl(origin, grant.token)).then(r => r.json());
  assert.equal(config.version, 1);
  const heading = config.bindings[0];
  assert.deepEqual(heading.sequence, ['Control+KeyK', 'KeyT']);

  const trial = await post(origin, '/api/review/' + grant.token + '/trial', {
    binding: 'heading', scope: 'write',
    events: [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 120, type: 'key', stroke: 'KeyT' }],
  }).then(r => r.json());
  assert.equal(trial.outcomes[0].action, 'insert-title');
});

test('创建与分析的输入校验返回清晰的 4xx 错误', async t => {
  const { origin } = await start(t);
  const empty = await post(origin, '/api/review-links', { profileId: 'studio', version: 1, bindings: [] });
  assert.equal(empty.status, 400);
  assert.equal((await empty.json()).code, 'selection-empty');
  const badProfile = await post(origin, '/api/review-links', { profileId: 'missing', version: 1, bindings: ['open'] });
  assert.equal(badProfile.status, 404);
  assert.equal((await badProfile.json()).code, 'profile');
  const badVersion = await post(origin, '/api/review-links', { profileId: 'studio', version: 99, bindings: ['open'] });
  assert.equal(badVersion.status, 404);
  assert.equal((await badVersion.json()).code, 'version');
  const analyze = await post(origin, '/api/review-links/analyze', {
    profileId: 'studio', version: 1, bindings: ['notes'],
  });
  assert.equal(analyze.status, 200);
  assert.equal((await analyze.json()).counts.blocked, 1);
  const listBefore = await (await fetch(origin + '/api/review-links')).json();
  assert.deepEqual(listBefore, []);
});
