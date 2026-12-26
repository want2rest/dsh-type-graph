/**
 * Background first-use indexing worker. Owns its SQLite connection; writes the
 * structure graph, auto scan/brief metadata and a bounded fulltext copy when
 * the graph is auto-created.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { warmProjectInline } from './warm.js'

async function run() {
  const { root, maxFiles, maxDepth } = workerData ?? {}
  return { ok: true, root: await warmProjectInline(root, { maxFiles, maxDepth }) }
}

run()
  .then((message) => parentPort.postMessage(message))
  .catch((error) => parentPort.postMessage({ ok: false, error: String(error?.message ?? error), code: error?.code }))
  .finally(() => parentPort.close())
