import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRelease, openRelease } from '../release/bundles.js';
import { Ledger } from '../workbench/ledger.js';
import { Studio } from '../workbench/service.js';
import { ReviewStore } from '../workbench/review-store.js';
import { ReviewService } from '../workbench/review-service.js';
import { close, createWorkbench, listen } from '../workbench/http.js';
import { launchBrowser } from './browser.js';
import { initialProfiles } from '../workbench/fixtures.js';
import { analyzeSelection } from '../mapping/review.js';
import { runTrial } from '../mapping/trial.js';

// 练习 007 验收：本地合成档案 + 正常授权操作，在真实 Chromium 中核对
// 冷缓存脚本预算、授权边界、前缀独立性、另一上下文、撤回即时失效与在途结果丢弃。

const BUDGET_LIMIT = 12 * 1024; // 12 KiB

const binding = (id, action, scope, ...sequence) => ({ id, action, scope, sequence });

// 两份内置合成档案（studio/portable）之外，再加一份专门构造前缀矩阵的档案：
// 公开短动作与未选内部延长动作共用前缀，另有“公开长动作 + 未选短前缀”的反向情形。
function syntheticLedgerData() {
  const seeded = initialProfiles.map(record => ({
    id: record.id,
    label: record.label,
    versions: [{
      number: 1, parent: null, timestamp: '2026-12-08T08:00:00.000Z', note: '初始档案',
      snapshot: structuredClone(record.profile),
    }],
  }));
  const lab = {
    id: 'review-lab',
    label: '评审合成档案',
    versions: [{
      number: 1,
      parent: null,
      timestamp: '2026-12-09T01:00:00.000Z',
      note: '合成前缀场景',
      snapshot: {
        device: 'desk',
        gap: 600,
        bindings: [
          binding('pub-open', 'open-draft', 'all', 'Control+KeyO'),
          binding('pub-find', 'find-note', 'write', 'Control+KeyK'),
          binding('in-head', 'insert-title', 'write', 'Control+KeyK', 'KeyT'),
          binding('in-preview', 'page-preview', 'layout', 'Control+KeyK'),
          binding('pub-grid', 'toggle-grid', 'layout', 'Control+KeyK', 'KeyG'),
          binding('pub-three', 'save-draft', 'write', 'Control+KeyK', 'KeyT', 'KeyS'),
          binding('pub-arrow', 'next-slide', 'present', 'ArrowRight'),
          binding('pub-print', 'page-preview', 'all', 'Control+KeyP'),
          binding('in-print-zoom', 'zoom-selection', 'present', 'Control+KeyP', 'KeyZ'),
        ],
      },
    }],
  };
  return { schema: 1, profiles: [...seeded, lab] };
}

function postJson(origin, path, body) {
  return fetch(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
}

async function createGrant(origin, payload) {
  const response = await postJson(origin, '/api/review-links', payload);
  if (response.status !== 201) {
    throw new Error('创建评审链接失败 ' + response.status + ' ' + await response.text());
  }
  return response.json();
}

async function jsSample(page) {
  return page.evaluate(() => {
    const resources = performance.getEntriesByType('resource').map(entry => ({
      path: new URL(entry.name).pathname,
      transfer: entry.transferSize,
      decoded: entry.decodedBodySize,
    }));
    const scripts = resources.filter(entry => entry.path.endsWith('.js') && entry.path.startsWith('/bundles/'));
    return { scripts, jsBytes: scripts.reduce((sum, script) => sum + script.transfer, 0) };
  });
}

async function expectRevokedPanel(page, label) {
  await page.waitForSelector('[data-review-revoked]', { timeout: 10000 });
  const alert = page.locator('[data-review-revoked][role="alert"]');
  assert.equal(await alert.count(), 1, label + ': 撤回面板应唯一');
  const text = await alert.innerText();
  assert.match(text, /收回/, label + ': 应提示链接已收回');
  assert.equal(await page.locator('#review-view').getAttribute('data-state'), 'revoked');
}

export async function verifyReview() {
  const directory = await mkdtemp(join(tmpdir(), 'review-exercise-'));
  let browser;
  let server;
  const contexts = [];
  const summary = { scenarios: {}, budget: {}, evidence: {} };
  try {
    const releasePath = join(directory, 'release');
    await buildRelease(releasePath);
    const release = await openRelease(releasePath);
    const ledgerPath = join(directory, 'ledger.json');
    await writeFile(ledgerPath, JSON.stringify(syntheticLedgerData()) + '\n');
    const ledger = await Ledger.open(ledgerPath);
    const reviewStorePath = join(directory, 'review-links.json');
    const reviewStore = await ReviewStore.open(reviewStorePath);
    const reviews = new ReviewService(ledger, reviewStore);
    server = await createWorkbench(new Studio(ledger), release, console, reviews);
    const origin = await listen(server, 0);
    browser = await launchBrowser();
    summary.chromium = browser.version();

    // ---- 授权：通过工作台自身的管理接口（正常授权操作）发出三条链接 ----
    const g1 = await createGrant(origin, {
      profileId: 'review-lab', version: 1, title: '007 主评审',
      bindings: ['pub-open', 'pub-find', 'pub-grid', 'pub-arrow', 'pub-print'],
    });
    const g3 = await createGrant(origin, {
      profileId: 'studio', version: 1, title: '固定版本核对', bindings: ['heading', 'open'],
    });
    const g4 = await createGrant(origin, {
      profileId: 'review-lab', version: 1, title: '下载收回核对', bindings: ['pub-arrow'],
    });
    summary.evidence.g1 = {
      tokenPrefix: g1.token.slice(0, 8),
      counts: g1.readyCount + ' ready / ' + g1.blockedCount + ' blocked',
      blocked: g1.items.filter(item => !item.independent).map(item => ({
        id: item.id, blockedBy: item.blockedBy.map(peer => peer.id),
      })),
    };
    assert.equal(g1.readyCount, 3);
    assert.equal(g1.blockedCount, 2);
    assert.deepEqual(
      g1.items.find(item => item.id === 'pub-find').blockedBy.map(peer => peer.id),
      ['in-head', 'pub-three'],
    );
    assert.deepEqual(
      g1.items.find(item => item.id === 'pub-print').blockedBy.map(peer => peer.id),
      ['in-print-zoom'],
    );

    // 差分证据：被闸门拦截的 pub-find，精简投影确实会给出失真回放，而原档案是超时触发。
    const labSnapshot = ledger.get('review-lab', 1).version.snapshot;
    const g1Analysis = analyzeSelection(labSnapshot, g1.bindings);
    const probeEvents = [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 700, type: 'wait' }];
    const reducedProbe = runTrial(g1Analysis.profile, { scope: 'write', events: probeEvents });
    const originalProbe = runTrial(labSnapshot, { scope: 'write', events: probeEvents });
    assert.equal(reducedProbe.outcomes[0].action, 'find-note');
    assert.equal(reducedProbe.outcomes[0].reason, 'complete');
    assert.equal(reducedProbe.outcomes[0].time, 0);
    assert.equal(originalProbe.outcomes[0].action, 'find-note');
    assert.equal(originalProbe.outcomes[0].reason, 'timeout');
    assert.equal(originalProbe.outcomes[0].time, 600);
    summary.scenarios.prefixDifferentialProven = true;

    // ================= 上下文 A：冷缓存打开主链接 =================
    const contextA = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(contextA);
    const pageA = await contextA.newPage();
    const faultsA = [];
    pageA.on('pageerror', error => faultsA.push(error.message));
    const cdpA = await contextA.newCDPSession(pageA);
    await cdpA.send('Network.enable');
    await cdpA.send('Network.setCacheDisabled', { cacheDisabled: true });
    const requestsA = [];
    pageA.on('request', request => requestsA.push(request.url()));

    await pageA.goto(origin + g1.link, { waitUntil: 'domcontentloaded' });
    await pageA.waitForSelector('#review-view[data-state="ready"]', { timeout: 15000 });
    await pageA.waitForFunction(() => performance.getEntriesByName('review:config-ready').length > 0);

    const initial = await jsSample(pageA);
    summary.budget.initial = initial;
    assert.equal(initial.scripts.length, 1, '配置可读前只应加载评审入口脚本');
    assert.match(initial.scripts[0].path, /^\/bundles\/review\/entry\.js$/);
    assert.ok(initial.jsBytes > 0 && initial.jsBytes <= BUDGET_LIMIT,
      '冷缓存入口脚本传输 ' + initial.jsBytes + ' 字节超过 12 KiB 预算');
    summary.scenarios.coldCacheBudget = true;

    // 配置只含六个所选动作，脱敏结论不含内部绑定标识。
    await pageA.waitForSelector('tr[data-binding-id="pub-find"]');
    assert.equal(await pageA.locator('#review-view table tbody tr').count(), 5);
    assert.equal(await pageA.locator('[data-readiness="blocked"]').count(), 2);
    assert.equal(await pageA.locator('button[data-action="verify-binding"]').count(), 3);
    const blockedButtons = pageA.locator('button[data-action="verify-blocked"]');
    assert.equal(await blockedButtons.count(), 2);
    assert.ok(await blockedButtons.first().isDisabled());
    const reviewTextA = await pageA.locator('#review-view').innerText();
    for (const internalId of ['in-head', 'in-preview', 'in-print-zoom', 'pub-three']) {
      assert.ok(!reviewTextA.includes(internalId), '评审页不得出现内部绑定 ' + internalId);
    }
    assert.ok(!reviewTextA.includes('合成前缀场景')); // 发布说明/档案备注不泄露
    summary.scenarios.configLeastPrivilege = true;

    // 进入获准试按：动态加载 trial 组件，只请求本令牌接口。
    await pageA.locator('button[data-action="verify-binding"][data-binding-id="pub-open"]').click();
    await pageA.waitForSelector('#review-trial-slot textarea[aria-label="试按序列"]', { timeout: 10000 });
    await pageA.waitForFunction(() =>
      performance.getEntriesByType('resource').some(entry =>
        new URL(entry.name).pathname.includes('/bundles/review/review-trial-')));
    const trialRequestPromiseA = pageA.waitForRequest(request => request.url().includes('/api/review/' + g1.token + '/trial'));
    await pageA.locator('button[data-action="review-play"]').click();
    const trialRequestA = await trialRequestPromiseA;
    assert.equal(trialRequestA.method(), 'POST');
    assert.equal(trialRequestA.postDataJSON().binding, 'pub-open');
    await pageA.waitForSelector('#review-trial-result [data-outcome-action="open-draft"]', { timeout: 10000 });
    assert.ok((await pageA.locator('#review-trial-result').innerText()).includes('打开草稿'));
    summary.scenarios.reviewTrialReadyAction = true;

    for (const url of requestsA) {
      if (url.includes('/api/')) {
        assert.ok(url.includes('/api/review/' + g1.token), '评审页只能访问自己的令牌接口：' + url);
      }
    }
    assert.ok(!requestsA.some(url => url.includes('/api/profiles') || url.includes('/api/catalog') ||
      url.includes('/api/review-links')), '进入试按不得请求档案目录/其他档案配置');
    summary.scenarios.noUnauthorizedConfigRequests = true;
    assert.deepEqual(faultsA, []);

    // 受限动作的 HTTP 闸门：422 且错误信息不泄露内部绑定。
    const blockedResponse = await postJson(origin, '/api/review/' + g1.token + '/trial', {
      binding: 'pub-find', scope: 'write',
      events: [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 700, type: 'wait' }],
    });
    assert.equal(blockedResponse.status, 422);
    const blockedPayload = await blockedResponse.json();
    assert.equal(blockedPayload.code, 'review-not-independent');
    assert.ok(!blockedPayload.message.includes('in-head'));
    summary.scenarios.blockedActionRefused = true;

    // ================= 上下文 B：另一上下文打开同一链接并试按 =================
    const contextB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(contextB);
    const pageB = await contextB.newPage();
    const faultsB = [];
    pageB.on('pageerror', error => faultsB.push(error.message));
    await pageB.goto(origin + g1.link, { waitUntil: 'domcontentloaded' });
    await pageB.waitForSelector('#review-view[data-state="ready"]', { timeout: 15000 });
    await pageB.locator('button[data-action="verify-binding"][data-binding-id="pub-grid"]').click();
    await pageB.waitForSelector('#review-trial-slot textarea[aria-label="试按序列"]', { timeout: 10000 });
    await pageB.locator('button[data-action="review-play"]').click();
    await pageB.waitForSelector('#review-trial-result [data-outcome-action="toggle-grid"]', { timeout: 10000 });
    assert.ok((await pageB.locator('#review-trial-result').innerText()).includes('切换参考线'));
    // 与原档案同一脚本的结果一致（pub-grid 是“公开长动作 + 未选短前缀”方向）。
    const gridEvents = [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 120, type: 'key', stroke: 'KeyG' }];
    const gridOriginal = runTrial(labSnapshot, { scope: 'layout', events: gridEvents });
    const gridReview = await postJson(origin, '/api/review/' + g1.token + '/trial', {
      binding: 'pub-grid', scope: 'layout', events: gridEvents,
    }).then(response => response.json());
    assert.deepEqual(gridReview.outcomes, gridOriginal.outcomes);
    summary.scenarios.secondContextSameLink = true;
    assert.deepEqual(faultsB, []);

    // ================= 版本固定：团队发布 v2 后原链接仍是 v1 =================
    const studioRecord = ledger.get('studio', 1);
    const draft = structuredClone(studioRecord.version.snapshot);
    draft.bindings.find(item => item.id === 'heading').sequence[1] = 'KeyY';
    const publishResponse = await postJson(origin, '/api/profiles/studio/publish', {
      base: 1, draft, note: '007 核对期间团队更新标题快捷键',
    });
    assert.equal(publishResponse.status, 201);
    assert.equal((await publishResponse.json()).version.number, 2);
    const g3Config = await fetch(origin + '/api/review/' + g3.token).then(response => response.json());
    assert.equal(g3Config.version, 1);
    assert.deepEqual(g3Config.bindings.find(item => item.id === 'heading').sequence, ['Control+KeyK', 'KeyT']);
    const g3Trial = await postJson(origin, '/api/review/' + g3.token + '/trial', {
      binding: 'heading', scope: 'write',
      events: [{ time: 0, type: 'key', stroke: 'Control+KeyK' }, { time: 120, type: 'key', stroke: 'KeyT' }],
    }).then(response => response.json());
    assert.equal(g3Trial.outcomes[0].action, 'insert-title');
    const headNow = await fetch(origin + '/api/profiles/studio').then(response => response.json());
    assert.equal(headNow.version.number, 2);
    summary.scenarios.versionPinned = true;

    // ================= 管理员上下文：正常授权操作 + 发出前独立性核对 UI =================
    const contextAdmin = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    contexts.push(contextAdmin);
    const pageAdmin = await contextAdmin.newPage();
    const faultsAdmin = [];
    pageAdmin.on('pageerror', error => faultsAdmin.push(error.message));
    await pageAdmin.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await pageAdmin.waitForSelector('#view[data-view="overview"]', { timeout: 15000 });
    await pageAdmin.locator('#navigation button[data-view="review-links"]').click();
    await pageAdmin.waitForSelector('[data-review-admin]', { timeout: 15000 });
    await pageAdmin.waitForSelector(`tr[data-grant-token="${g1.token}"]`);

    // 合成档案的发前核对：取消内部延长链后，公开短动作行实时翻为“前缀受限”。
    await pageAdmin.locator('[data-admin-profile]').selectOption('review-lab');
    await pageAdmin.waitForSelector('tr[data-binding-id="pub-find"][data-binding-id] [data-binding-check]');
    await pageAdmin.locator('tr[data-binding-id="in-head"] [data-binding-check]').uncheck();
    await pageAdmin.locator('tr[data-binding-id="pub-three"] [data-binding-check]').uncheck();
    await pageAdmin.locator('tr[data-binding-id="in-print-zoom"] [data-binding-check]').uncheck();
    await pageAdmin.waitForSelector('tr[data-binding-id="pub-find"] [data-live-ready="blocked"]');
    const findDetail = await pageAdmin.locator('tr[data-binding-id="pub-find"] [data-live-detail]').innerText();
    assert.ok(findDetail.includes('in-head') && findDetail.includes('pub-three'));
    await pageAdmin.waitForSelector('tr[data-binding-id="pub-print"] [data-live-ready="blocked"]');
    const summaryText = await pageAdmin.locator('[data-admin-summary]').innerText();
    assert.match(summaryText, /已选\s*6\s*项/);
    assert.match(summaryText, /可独立如实试按\s*4\s*项/);
    assert.match(summaryText, /前缀受限\s*2\s*项/);
    summary.scenarios.adminPreSendAnalysisUi = true;

    // 通过管理 UI 真的生成一条链接（正常授权操作）。
    const createResponsePromise = pageAdmin.waitForResponse(response =>
      response.url().endsWith('/api/review-links') && response.request().method() === 'POST');
    await pageAdmin.locator('[data-admin-create]').click();
    const createResponse = await createResponsePromise;
    assert.equal(createResponse.status(), 201);
    await pageAdmin.waitForSelector('[data-admin-link]');
    const uiLink = await pageAdmin.locator('[data-admin-link]').inputValue();
    const gUiToken = uiLink.split('/review/').pop();
    assert.match(gUiToken, /^rvl_/);
    assert.equal(await pageAdmin.locator('[data-admin-result] .badge-blocked').count(), 2);
    summary.scenarios.adminCreateViaChromium = true;
    assert.deepEqual(faultsAdmin, []);

    // ================= 在途结果竞态：A 的试按响应被延迟，管理员同时收回 G1 =================
    await pageA.route('**/api/review/' + g1.token + '/trial', async route => {
      try {
        const held = await route.fetch(); // 请求先到达服务器并处理（授权当时仍有效）
        await new Promise(resolve => setTimeout(resolve, 1500));
        await route.fulfill({ response: held }); // 延迟返回给页面
      } catch {
        try { await route.abort(); } catch { /* 请求已被页面侧放弃 */ }
      }
    });
    const raceRequestPromise = pageA.waitForRequest(request =>
      request.url().includes('/api/review/' + g1.token + '/trial'));
    await pageA.locator('button[data-action="review-play"]').click();
    await raceRequestPromise;

    const revokeResponsePromise = pageAdmin.waitForResponse(response =>
      response.url().includes('/api/review-links/' + g1.token + '/revoke') && response.request().method() === 'POST');
    await pageAdmin.locator(`tr[data-grant-token="${g1.token}"] button[data-action="revoke"]`).click();
    const revokeResponse = await revokeResponsePromise;
    assert.equal(revokeResponse.status(), 200);
    await pageAdmin.waitForSelector(`tr[data-grant-token="${g1.token}"][data-grant-state="revoked"]`);
    summary.scenarios.adminRevokeViaChromium = true;

    // 早已打开的 A 必须进入收回面板；延迟返回的旧结果不得渲染为可操作结果。
    await expectRevokedPanel(pageA, '上下文 A（在途竞态）');
    await new Promise(resolve => setTimeout(resolve, 2200)); // 等被延迟的响应落地
    assert.equal(await pageA.locator('#review-trial-result [data-outcome-action]').count(), 0);
    assert.equal(await pageA.locator('[data-review-report]').count(), 0);
    summary.scenarios.inFlightResultDiscarded = true;

    // 另一上下文 B 中早已打开的页面也通过状态轮询/下次查询被锁定。
    await expectRevokedPanel(pageB, '上下文 B（已打开）');
    summary.scenarios.openPagesLockAfterRevoke = true;

    // 撤回后的 HTTP 契约：查询、状态、试按、下载一律 403。
    const postRevokeChecks = [
      ['GET', origin + '/api/review/' + g1.token],
      ['GET', origin + '/api/review/' + g1.token + '/status'],
      ['GET', origin + '/api/review/' + g1.token + '/export'],
    ];
    for (const [method, url] of postRevokeChecks) {
      const response = await fetch(url, { method });
      assert.equal(response.status, 403, url);
      assert.equal((await response.json()).code, 'review-revoked', url);
    }
    const revokedTrial = await postJson(origin, '/api/review/' + g1.token + '/trial', {
      binding: 'pub-open', scope: 'write', events: [],
    });
    assert.equal(revokedTrial.status, 403);
    assert.equal((await revokedTrial.json()).code, 'review-revoked');
    summary.scenarios.postRevokeHttpRejected = true;

    // 撤回后用全新上下文冷打开同一链接：直接看到收回面板。
    const contextC = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(contextC);
    const pageC = await contextC.newPage();
    const faultsC = [];
    pageC.on('pageerror', error => faultsC.push(error.message));
    await pageC.goto(origin + g1.link, { waitUntil: 'domcontentloaded' });
    await expectRevokedPanel(pageC, '撤回后新上下文');
    assert.deepEqual(faultsC, []);
    summary.scenarios.freshOpenAfterRevoke = true;

    // 下载按钮在收回后走拒绝路径并锁定页面（不产生评审下载）。
    const contextD = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(contextD);
    const pageD = await contextD.newPage();
    const faultsD = [];
    pageD.on('pageerror', error => faultsD.push(error.message));
    await pageD.goto(origin + g4.link, { waitUntil: 'domcontentloaded' });
    await pageD.waitForSelector('#review-view[data-state="ready"]', { timeout: 15000 });
    const g4Revoke = await postJson(origin, '/api/review-links/' + g4.token + '/revoke', {});
    assert.equal(g4Revoke.status, 200);
    let downloadHappened = false;
    pageD.on('download', () => { downloadHappened = true; });
    await pageD.locator('button[data-action="download-review"]').click();
    await expectRevokedPanel(pageD, '下载被拒后');
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(downloadHappened, false);
    assert.equal(faultsD.length, 0, faultsD.join('; '));
    summary.scenarios.downloadRejectedAfterRevoke = true;

    summary.ok = true;
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    if (browser) await browser.close();
    if (server?.listening) await close(server);
    await rm(directory, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  verifyReview().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
