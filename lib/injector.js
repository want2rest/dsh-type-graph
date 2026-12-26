/**
 * DSH agent-context integration. On direct user steps, append a compact
 * type-graph notice when an eligible graph exists. Message content is not
 * classified: the only gate is whether a graph exists. Injection is latest-wins
 * and content-addressed: recompute the view for the latest task; append a new
 * numbered notice only when its rendered text differs from the last one. Old
 * notices stay in DSH's append-only history and are superseded by the newest.
 * Existing implicit indexing is opt-in (config.autoIndex === true): when enabled
 * and no graph exists in an eligible workspace, start bounded background
 * indexing and inject the notice into the next admitted step once ready.
 * Failures never block a turn.
 */
import { randomUUID } from 'node:crypto'
import { openDb } from './db.js'
import { autoIndexAllowed, buildInjectionContext, clampContextChars, DEFAULT_CONTEXT_CHARS, warmProject } from './context.js'
import { discover } from './project.js'

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** Same shape as @deepseek-ai/dsh-llm createUserMessage, without importing a bundled package. */
export function makeContextNotice(text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'type-graph-context',
      form: 'notice',
      summary: 'Type-graph compact project context',
    },
  })
}

function directUserText(messages) {
  let found = false
  const parts = []
  for (const message of messages ?? []) {
    if (message?.source?.kind !== 'user') continue
    found = true
    for (const block of message.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return found ? parts.join('\n').slice(0, 20000) : null
}

function warn(ctx, error) {
  try {
    ctx.logger?.warn?.(`type-graph context: ${error?.message ?? String(error)}`)
  } catch {
    /* logging must never break a turn */
  }
}

function readContextText(file, root, cwd, task, maxChars, revision = 1) {
  let db
  try {
    db = openDb(file)
    return buildInjectionContext(db, { root, cwd, task, maxChars, revision })
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore close error */
    }
  }
}

async function currentCwd(ctx, agent, signal) {
  const fallback = agent?.session?.header?.cwd || process.cwd()
  try {
    const wd = ctx.get('workingDirectory')
    if (wd && typeof wd.ensure === 'function') return await wd.ensure(agent, signal)
    return fallback
  } catch {
    return fallback
  }
}

/**
 * Register the pre-step listener. Config:
 *   inject: false          disable automatic context entirely
 *   autoIndex: true        opt in to bounded implicit first-use indexing (default false)
 *   injectMaxChars: 800    compact text budget, clamped to 320..2400
 *   autoIndexMaxFiles: 3000  bound for opt-in implicit indexing (auto-created graphs include controlled fulltext)
 */
export function registerInjection(ctx, config = {}) {
  if (config?.inject === false) return
  const maxChars = clampContextChars(config?.injectMaxChars ?? DEFAULT_CONTEXT_CHARS)
  const autoIndex = config?.autoIndex === true
  const states = new WeakMap()
  const stateOf = (agent) => {
    let state = states.get(agent)
    if (!state) {
      state = { lastBase: null, revision: 0, task: '', bootstrapStarted: false, bootstrapping: false }
      states.set(agent, state)
    }
    return state
  }

  // Build the view for the current task/graph. The revision-1 rendering is the
  // value identity: unchanged views are not re-sent. On a real change, render
  // once more with the update banner so the total stays inside maxChars.
  const composeNotice = (state, { file, root, cwd, task, maxChars }) => {
    const base = readContextText(file, root, cwd, task, maxChars, 1)
    if (!base || base === state.lastBase) return null
    let text = base
    if (state.revision > 0) {
      const nextRevision = state.revision + 1
      text = readContextText(file, root, cwd, task, maxChars, nextRevision)
      if (!text) return null
      state.revision = nextRevision
    } else {
      state.revision = 1
    }
    state.lastBase = base
    return text
  }

  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (!decision || decision.kind === 'reject') return decision
    try {
      const task = directUserText(decision.messages)
      if (task === null) return decision
      const state = stateOf(agent)
      state.task = task
      const cwd = await currentCwd(ctx, agent, signal)
      const found = discover(cwd)
      if (found.found) {
        if (found.disabled) return decision
        const text = composeNotice(state, { file: found.file, root: found.path, cwd, task, maxChars })
        if (!text) return decision
        return { ...decision, messages: [...decision.messages, makeContextNotice(text)] }
      }
      if (!autoIndex || state.bootstrapStarted) return decision
      if (agent?.session?.header?.origin === 'subagent') return decision
      if (!autoIndexAllowed(cwd)) return decision
      state.bootstrapStarted = true
      state.bootstrapping = true
      warmProject(cwd, { maxFiles: config?.autoIndexMaxFiles ?? 3000, maxDepth: 8 })
        .then((root) => {
          state.bootstrapping = false
          if (!root) return
          const ready = discover(root)
          if (!ready.found || ready.disabled) return
          const text = composeNotice(state, { file: ready.file, root: ready.path, cwd, task: state.task, maxChars })
          if (!text) return
          try {
            agent.inject(makeContextNotice(text))
          } catch (error) {
            warn(ctx, error)
          }
        })
        .catch((error) => {
          state.bootstrapping = false
          warn(ctx, error)
        })
    } catch (error) {
      warn(ctx, error)
    }
    return decision
  })
}
