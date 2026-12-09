import { resolve, dirname, join } from 'node:path';
import { createWorkbench, listen } from './workbench/http.js';
import { Ledger } from './workbench/ledger.js';
import { Studio } from './workbench/service.js';
import { ReviewStore } from './workbench/review-store.js';
import { ReviewService } from './workbench/review-service.js';
import { buildRelease, ensureRelease } from './release/bundles.js';

const [command = 'serve', ...extra] = process.argv.slice(2);
const output = resolve('.build');
const state = resolve(process.env.STUDIO_STATE ?? '.studio/profiles.json');
const reviewState = resolve(process.env.REVIEW_STATE ?? join(dirname(state), 'review-links.json'));

async function serve() {
  const port = Number(process.env.PORT ?? '4173');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效');
  const [release, ledger, reviewStore] = await Promise.all([
    ensureRelease(output),
    Ledger.open(state),
    ReviewStore.open(reviewState),
  ]);
  const reviews = new ReviewService(ledger, reviewStore);
  const server = await createWorkbench(new Studio(ledger), release, console, reviews);
  console.log('键盘工作流调校台 ' + await listen(server, port));
  console.log('评审链接存储 ' + reviewState);
}

if (extra.length) throw new Error('命令不接受额外参数');

switch (command) {
  case 'serve':
    await serve();
    break;
  case 'build':
    console.log(JSON.stringify(await buildRelease(output), null, 2));
    break;
  case 'verify': {
    const { verify } = await import('./checks/acceptance.js');
    await verify();
    break;
  }
  case 'review': {
    const { verifyReview } = await import('./checks/review.js');
    await verifyReview();
    break;
  }
  default:
    throw new Error('可用命令为 serve、build、verify 与 review');
}
