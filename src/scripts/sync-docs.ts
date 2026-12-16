import { DocsStore } from '../docs/store.js';

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const namespaceArgIdx = args.indexOf('--namespace');
  const namespace = namespaceArgIdx >= 0 ? args[namespaceArgIdx + 1] : undefined;

  const store = new DocsStore();
  await store.init();
  const stats = await store.refresh({ namespace, force });
  const written = await store.writeBundleToDir();

  for (const item of written) {
    const kb = (item.bytes / 1024).toFixed(1);
    console.log(
      `Synced namespace "${item.namespace}": ${item.pages} pages -> ${item.filePath} (${kb} KB)`,
    );
  }
  console.log(
    `Done in ${stats.durationMs}ms (total=${stats.pagesTotal}, updated=${stats.pagesUpdated}, unchanged=${stats.pagesUnchanged}, failed=${stats.pagesFailed})`,
  );

  if (stats.pagesFailed > 0 || stats.pagesTotal === 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Failed to sync docs:', err);
  process.exit(1);
});
