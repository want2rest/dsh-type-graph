/**
 * Shared background warm-up routine. Runs inside the indexing worker, and is
 * reused as the time-sliced fallback when a worker cannot be started.
 */
import { existsSync } from 'node:fs'
import { saveBrief, recordScan } from './brief.js'
import { adoptProject, closeProject, createProject, discover, isTypeGraphProject, openProject } from './project.js'
import { rebuildSearch } from './search.js'

export async function warmProjectInline(root, { maxFiles = 3000, maxDepth = 8, forceAdopt = false } = {}) {
  const existing = discover(root)
  if (existing.found) {
    if (existing.disabled) return null
    if (!forceAdopt) return existing.path
  }
  if (!isTypeGraphProject(root)) {
    try {
      createProject(root, { fulltext: true })
    } catch (error) {
      if (error?.code !== 'E_EXISTS' || !isTypeGraphProject(root)) throw error
    }
  }
  await adoptProject(root, { projectRoot: root, maxFiles, maxDepth, chunks: true })
  try {
    const project = openProject(root)
    try {
      // Auto-created graphs get a bounded fulltext copy by default, so a first
      // search does not require a separate index:true step. Respect an existing
      // project's explicit fulltext=0 choice: rebuildSearch is then a no-op.
      rebuildSearch(project.db, root)
      const brief = saveBrief(project.db)
      recordScan(project.db, { files: brief.files, chunks: brief.chunks, mode: 'auto' })
    } finally {
      closeProject(project)
    }
  } catch {
    /* The index is usable even if the cached brief could not be written. */
  }
  return existsSync(root) ? root : null
}
