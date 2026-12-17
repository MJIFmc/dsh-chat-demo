/**
 * DSH session bridge for the chat-demo integration (Phase 3).
 *
 * The DSH Session log is the single source of truth: chat-demo becomes an
 * alternate front-end. This module exposes same-origin HTTP endpoints that map
 * DSH `chat`-preset sessions to chat-demo's local Session/Message shapes and
 * streams an assistant turn in the event vocabulary chat-demo already parses.
 *
 * No session files are touched directly: reads go through `ctx.sessionQuery`,
 * and writes (create/prompt/rename/archive) go through `ctx.sessionController`
 * and `ctx.workspaceRegistry`.
 */
import { randomUUID } from 'node:crypto'

const BRIDGE_PATH = '/chat-demo/dsh'
const CHAT_PRESET = 'chat'
/** Thread-local cache of DSH attachment references needed to serve bytes. */
const attachmentRefs = new Map()
const ATTACHMENT_CACHE_LIMIT = 2000

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const errorMessage = (error) =>
  String(error?.message ?? error?.cause?.message ?? error)

const sendJson = (res, status, payload) => {
  if (res.headersSent) {
    res.end()
    return
  }
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

const sendError = (res, status, message) =>
  sendJson(res, status, { error: { message, type: 'dsh_bridge_error' } })

/** Reuse the same browser-session fence as the plugin's other routes. */
const rejected = (ctx, req, res) => {
  const connection = ctx.get('connection')
  if (connection === undefined || typeof connection.requestRejection !== 'function') {
    return false
  }
  const rejection = connection.requestRejection(req)
  if (rejection === undefined) {
    return false
  }
  res.statusCode = rejection
  res.end()
  return true
}

const readJsonBody = (req, limit = 2 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })

const rememberAttachment = (id, kind, ref) => {
  if (typeof id !== 'string' || id.length === 0) {
    return
  }
  if (attachmentRefs.size >= ATTACHMENT_CACHE_LIMIT) {
    const oldest = attachmentRefs.keys().next().value
    if (oldest !== undefined) {
      attachmentRefs.delete(oldest)
    }
  }
  attachmentRefs.set(id, { kind, ref })
}

const textOfContent = (content) =>
  (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')

/** chat-demo FileAttachment entries derived from DSH content blocks. */
const filesOfContent = (content) => {
  const files = []
  for (const block of Array.isArray(content) ? content : []) {
    if ((block?.type === 'image' || block?.type === 'file') && isRecord(block.attachment)) {
      const ref = block.attachment
      const id = typeof ref.attachmentId === 'string' ? ref.attachmentId : undefined
      if (id === undefined) {
        continue
      }
      const isImage = block.type === 'image'
      rememberAttachment(id, isImage ? 'image' : 'file', ref)
      files.push({
        id,
        serverId: null,
        ...(isImage ? { imageSizeChecked: true } : {}),
        name: typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : isImage ? 'image' : 'file',
        size: typeof ref.bytes === 'number' ? ref.bytes : 0,
        isImage,
        mimeType: isImage && typeof ref.mediaType === 'string' ? ref.mediaType : '',
      })
    }
  }
  return files
}

const isChatSession = (header, events) => {
  if (header?.agentPreset === CHAT_PRESET) {
    return true
  }
  for (const event of events ?? []) {
    if (event?.type === 'agent-preset/selected' && event.data?.agentPreset === CHAT_PRESET) {
      return true
    }
  }
  return false
}

const lastTitle = (events) => {
  let title = ''
  for (const event of events ?? []) {
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
      title = event.data.title
    }
  }
  return title
}

/**
 * Convert a DSH Session (header + raw events) into the chat-demo Session shape.
 * DSH assistant steps inside one turn are folded into one reply message; only
 * human-visible reasoning/text content is mapped (tool calls/results omitted).
 */
const convertSession = (header, events, title) => {
  const messages = []
  let assistant = null
  let lastTime = typeof header.createdAt === 'number' ? header.createdAt : Date.now()

  const closeAssistant = () => {
    if (assistant === null) {
      return
    }
    if (
      assistant.blocks.length === 0 &&
      assistant.status === 'done' &&
      assistant.error === undefined
    ) {
      assistant = null
      return
    }
    messages.push({
      id: assistant.id,
      role: 'assistant',
      createdAt: assistant.createdAt,
      model: assistant.model,
      thinking: assistant.blocks.some((block) => block.type === 'thinking'),
      search: false,
      prefix: false,
      status: assistant.status,
      blocks: assistant.blocks,
      ...(assistant.error === undefined ? {} : { error: assistant.error }),
    })
    assistant = null
  }

  for (const event of events ?? []) {
    if (typeof event?.time === 'number') {
      lastTime = event.time
    }
    if (event?.type === 'user/message') {
      const data = event.data
      if (data?.source?.kind !== 'user') {
        continue // latest-reminder, injected context, etc.
      }
      closeAssistant()
      messages.push({
        id: typeof data.id === 'string' ? data.id : `user-${event.seq}`,
        role: 'user',
        content: textOfContent(data.content),
        files: filesOfContent(data.content),
        createdAt: event.time,
      })
      continue
    }
    if (event?.type === 'assistant/message') {
      const message = event.data?.message
      if (!isRecord(message)) {
        continue
      }
      if (assistant === null) {
        assistant = {
          id: typeof message.id === 'string' ? message.id : `assistant-${event.seq}`,
          createdAt: event.time,
          model: typeof message.source?.model === 'string' ? message.source.model : null,
          status: 'done',
          blocks: [],
        }
      }
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'reasoning' && typeof block.text === 'string' && block.text.length > 0) {
          assistant.blocks.push({ type: 'thinking', thinking: block.text })
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          assistant.blocks.push({ type: 'text', text: block.text })
        }
      }
      if (event.data?.interrupted === true) {
        assistant.status = 'stopped'
      }
      continue
    }
    if (event?.type === 'turn/end') {
      const reason = event.data?.reason
      if (reason?.kind === 'error' && assistant !== null) {
        assistant.status = 'error'
        assistant.error = {
          kind: 'protocol',
          message:
            typeof reason.error?.message === 'string' ? reason.error.message : 'DSH turn failed',
        }
      }
      closeAssistant()
    }
  }
  closeAssistant()

  return {
    id: header.id,
    title,
    createdAt: typeof header.createdAt === 'number' ? header.createdAt : lastTime,
    updatedAt: lastTime,
    messages,
  }
}

/** DSH hide-list for archived sessions (global across workspaces). */
const archivedSessionIds = (ctx) => {
  try {
    const ids = ctx.get('workspaceRegistry')?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids : [])
  } catch {
    return new Set()
  }
}

const readSessionSnapshot = async (ctx, sessionId) => {
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new Error('sessionQuery service is unavailable')
  }
  return query.readSession(sessionId)
}


/** Resolve a creation target (Workspace, or cwd) for a new chat session. */
const creationTarget = async (ctx, hostSessionId) => {
  const workspaces = ctx.get('workspaceRegistry')
  const query = ctx.get('sessionQuery')
  let cwd
  if (typeof hostSessionId === 'string' && hostSessionId.length > 0) {
    try {
      const snapshot = await query.readSession(hostSessionId)
      cwd = snapshot.session?.cwd
    } catch {
      cwd = undefined
    }
  }
  if (typeof cwd === 'string' && cwd.length > 0 && workspaces !== undefined) {
    try {
      const workspace = await workspaces.resolveByPath(cwd)
      if (workspace !== undefined) {
        return { workspaceId: workspace.id }
      }
    } catch {
      // fall through to cwd
    }
    return { cwd }
  }
  if (workspaces !== undefined) {
    try {
      const list = workspaces.list?.() ?? []
      if (list.length > 0) {
        return { workspaceId: list[0].id }
      }
    } catch {
      // fall through
    }
  }
  const workingDirectory = ctx.get('workingDirectory')
  const fallback = workingDirectory?.defaultDirectory
  return typeof fallback === 'string' ? { cwd: fallback } : {}
}

/** Pick the provider that advertises a model (account route preferred). */
const providerForModel = async (ctx, modelId) => {
  const llm = ctx.get('llm')
  if (llm === undefined) {
    return undefined
  }
  const providers = (() => {
    try {
      return (llm.listProviders?.() ?? []).map((provider) => provider.id)
    } catch {
      return []
    }
  })()
  const ordered = []
  const account = ctx.get('deepseekAccount')
  if (account !== undefined) {
    ordered.push('deepseek-account')
  }
  ordered.push('deepseek-official')
  for (const id of providers) {
    if (!ordered.includes(id)) {
      ordered.push(id)
    }
  }
  for (const provider of ordered) {
    try {
      const models = await llm.listModels(provider)
      if ((models ?? []).some((model) => model.id === modelId)) {
        return provider
      }
    } catch {
      // try the next provider
    }
  }
  return undefined
}

const selectModelForNewSession = async (ctx, sessionId, modelId, thinking) => {
  if (typeof modelId !== 'string' || modelId.length === 0) {
    return
  }
  const controller = ctx.get('sessionController')
  if (controller === undefined) {
    return
  }
  const provider = await providerForModel(ctx, modelId)
  if (provider === undefined) {
    return
  }
  await controller.selectModel({
    sessionId,
    provider,
    model: modelId,
    ...(thinking === false ? { reasoningEffort: 'off' } : {}),
  })
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

const listSessions = async (ctx, req, res) => {
  const controller = ctx.get('sessionController')
  const query = ctx.get('sessionQuery')
  const archived = archivedSessionIds(ctx)
  const signal = AbortSignal.timeout(30000)
  let summaries = []
  let listLoaded = false
  try {
    if (controller !== undefined) {
      summaries = (await controller.list({}, signal)).items
      listLoaded = true
    }
  } catch {
    summaries = []
  }
  if (!listLoaded && query !== undefined) {
    try {
      const records = await query.listSessions(signal)
      const chat = records.filter((record) => record.header?.agentPreset === CHAT_PRESET)
      const titleResults = await query.readTitleSnapshots(
        chat.map((record) => record.header.id),
        signal
      )
      const titleById = new Map()
      for (const result of titleResults ?? []) {
        if (result?.status === 'fulfilled') {
          titleById.set(
            result.value?.session?.id ?? result.value?.sessionId,
            result.value?.title?.title
          )
        }
      }
      summaries = chat.map((record) => ({
        sessionId: record.header.id,
        updatedAt: record.header.createdAt,
        projections: { values: { agentPreset: record.header.agentPreset, title: titleById.get(record.header.id) } },
      }))
    } catch {
      summaries = []
    }
  }
  const sessions = summaries
    .filter((item) => {
      const values = item?.projections?.values ?? {}
      if (values.agentPreset !== CHAT_PRESET) {
        return false
      }
      if (item.origin !== undefined || item.parentSessionId !== undefined) {
        return false
      }
      if (archived.has(item.sessionId)) {
        return false // archived DSH sessions are hidden from grouping surfaces
      }
      return true
    })
    .map((item) => ({
      id: item.sessionId,
      title: typeof item.projections?.values?.title === 'string' ? item.projections.values.title : '',
      createdAt: item.updatedAt,
      updatedAt: item.updatedAt,
    }))
  sendJson(res, 200, { sessions })
}

const getSession = async (ctx, res, sessionId) => {
  let snapshot
  try {
    snapshot = await readSessionSnapshot(ctx, sessionId)
  } catch (error) {
    if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' || /not found/i.test(errorMessage(error))) {
      sendError(res, 404, `session ${sessionId} not found`)
      return
    }
    throw error
  }
  const { session: header, events } = snapshot
  if (archivedSessionIds(ctx).has(sessionId)) {
    sendError(res, 404, `session ${sessionId} is archived`)
    return
  }
  if (!isChatSession(header, events)) {
    sendError(res, 404, `session ${sessionId} is not a chat session`)
    return
  }
  const session = convertSession(header, events, lastTitle(events))
  sendJson(res, 200, { session })
}

const renameSession = async (ctx, req, res, sessionId) => {
  const body = await readJsonBody(req)
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (title.length === 0) {
    sendError(res, 400, 'title is required')
    return
  }
  const controller = ctx.get('sessionController')
  if (controller === undefined) {
    sendError(res, 503, 'sessionController is unavailable')
    return
  }
  const result = await controller.rename({ sessionId, title })
  sendJson(res, 200, { title: result.title, seq: result.seq })
}

const archiveSession = async (ctx, res, sessionId) => {
  const workspaces = ctx.get('workspaceRegistry')
  if (workspaces === undefined) {
    sendJson(res, 501, { error: { message: 'archive is unavailable in this profile' } })
    return
  }
  await workspaces.archiveSession(sessionId, { stopActivity: true })
  sendJson(res, 200, { archived: true, sessionId })
}

const serveAttachment = async (ctx, req, res, attachmentId) => {
  const entry = attachmentRefs.get(attachmentId)
  if (entry === undefined) {
    sendError(res, 404, 'attachment not found (open its session first)')
    return
  }
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    sendError(res, 503, 'attachments service is unavailable')
    return
  }
  if (entry.kind === 'image') {
    const stored = await attachments.readImage(entry.ref)
    const data = Buffer.from(stored.data)
    res.writeHead(200, {
      'content-type': entry.ref.mediaType ?? 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    })
    res.end(data)
    return
  }
  const chunks = []
  for await (const chunk of attachments.readFileStream(entry.ref)) {
    chunks.push(Buffer.from(chunk))
  }
  const data = Buffer.concat(chunks)
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
  })
  res.end(data)
}

// ---------------------------------------------------------------------------
// Prompt streaming (DSH follow -> chat-demo SSE events)
// ---------------------------------------------------------------------------

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

const promptSession = async (ctx, req, res, sessionId) => {
  const controller = ctx.get('sessionController')
  const query = ctx.get('sessionQuery')
  if (controller === undefined || query === undefined) {
    sendError(res, 503, 'DSH session services are unavailable')
    return
  }
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendError(res, 400, errorMessage(error))
    return
  }
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (text.length === 0) {
    sendError(res, 400, 'text is required')
    return
  }
  const hostSessionId = typeof body.hostSession === 'string' ? body.hostSession : undefined

  let before
  try {
    before = await readSessionSnapshot(ctx, sessionId)
  } catch (error) {
    if (
      error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND' ||
      /not found/i.test(errorMessage(error))
    ) {
      before = null
    } else {
      sendError(res, 500, errorMessage(error))
      return
    }
  }
  let exists = before !== null
  if (exists && archivedSessionIds(ctx).has(sessionId)) {
    sendError(res, 409, 'session is archived')
    return
  }
  let created = false
  if (!exists) {
    try {
      const target = await creationTarget(ctx, hostSessionId)
      const result = await controller.create({
        sessionId,
        agentPreset: CHAT_PRESET,
        ...target,
      })
      if (result.sessionId !== sessionId) {
        sendError(res, 409, `DSH created a different session id: ${result.sessionId}`)
        return
      }
      created = true
    } catch (error) {
      sendError(res, 409, errorMessage(error))
      return
    }
    if (created && typeof body.model === 'string') {
      try {
        await selectModelForNewSession(ctx, sessionId, body.model, body.thinking)
      } catch (error) {
        console.error('[dsh-chat-demo] model selection failed:', errorMessage(error))
      }
    }
  }

  let startSeq = -1
  let baseTurn = 0
  try {
    const current = before ?? (await query.readSession(sessionId))
    startSeq = current.events.at(-1)?.seq ?? -1
    for (const event of current.events) {
      if (event.type === 'turn/start' && typeof event.data?.turn === 'number') {
        baseTurn = Math.max(baseTurn, event.data.turn)
      }
    }
  } catch {
    // startSeq stays -1; follow still delivers the new turn.
  }

  const abort = new AbortController()
  let finished = false
  let sawTurnStart = false
  let targetTurn = null
  let currentTurn = null
  const expectedTurn = baseTurn + 1
  let pendingTargetTurn = false
  let blockIndex = 0
  let openBlock = null
  const dirtySteps = new Set()
  const attemptSteps = new Map()

  const write = (event, data) => {
    if (res.writableEnded || finished) {
      return
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  const closeBlock = () => {
    if (openBlock === null) {
      return
    }
    write('content_block_stop', { type: 'content_block_stop', index: openBlock.index })
    openBlock = null
  }
  const openContentBlock = (kind) => {
    if (openBlock !== null && openBlock.kind === kind) {
      return openBlock
    }
    closeBlock()
    const index = blockIndex++
    openBlock = { kind, index }
    write('content_block_start', {
      type: 'content_block_start',
      index,
      content_block:
        kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' },
    })
    return openBlock
  }
  const emitDelta = (kind, value) => {
    if (typeof value !== 'string' || value.length === 0) {
      return
    }
    const block = openContentBlock(kind)
    write('content_block_delta', {
      type: 'content_block_delta',
      index: block.index,
      delta: kind === 'text' ? { type: 'text_delta', text: value } : { type: 'thinking_delta', thinking: value },
    })
  }
  const emitWholeBlock = (kind, value) => {
    if (typeof value !== 'string' || value.length === 0) {
      return
    }
    closeBlock()
    const index = blockIndex++
    write('content_block_start', {
      type: 'content_block_start',
      index,
      content_block:
        kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' },
    })
    write('content_block_delta', {
      type: 'content_block_delta',
      index,
      delta: kind === 'text' ? { type: 'text_delta', text: value } : { type: 'thinking_delta', thinking: value },
    })
    write('content_block_stop', { type: 'content_block_stop', index })
  }
  const finish = (message) => {
    if (finished) {
      return
    }
    closeBlock()
    if (message !== undefined) {
      write('error', { error: { message } })
    } else {
      write('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
      })
      write('message_stop', { type: 'message_stop' })
    }
    finished = true
    try {
      res.end()
    } catch {
      // response already gone
    }
    try {
      abort.abort()
    } catch {
      // ignore
    }
  }
  const handleChunk = (chunk, step) => {
    if (!isRecord(chunk)) {
      return
    }
    switch (chunk.type) {
      case 'text-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          emitDelta('text', chunk.text)
          if (typeof step === 'number') {
            dirtySteps.add(step)
          }
        }
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string' && chunk.text.length > 0) {
          emitDelta('thinking', chunk.text)
          if (typeof step === 'number') {
            dirtySteps.add(step)
          }
        }
        break
      case 'tool-call-delta':
        closeBlock()
        break
      case 'block-start':
        if (chunk.blockType === 'tool-call') {
          closeBlock()
        }
        break
      default:
        break
    }
  }
  const replayStreamRecords = (records, step) => {
    for (const record of records ?? []) {
      if (!isRecord(record)) {
        continue
      }
      if ((record.type === 'text-chunks' || record.type === 'reasoning-chunks') && Array.isArray(record.texts)) {
        for (const text of record.texts) {
          handleChunk(
            { type: record.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta', text },
            step
          )
        }
      } else if (record.type === 'chunk' && isRecord(record.chunk)) {
        handleChunk(record.chunk, step)
      }
    }
  }
  const handleEvent = (event) => {
    if (!isRecord(event)) {
      return
    }
    switch (event.type) {
      case 'turn/start':
        if (typeof event.data?.turn === 'number') {
          currentTurn = event.data.turn
          if (pendingTargetTurn && targetTurn === null) {
            targetTurn = currentTurn
            pendingTargetTurn = false
          }
          if (targetTurn === null && currentTurn > baseTurn) {
            targetTurn = currentTurn
          }
          sawTurnStart = true
        }
        break
      case 'user/message':
        if (event.data?.source?.kind === 'user' && event.seq > startSeq && targetTurn === null) {
          targetTurn = currentTurn ?? expectedTurn
        }
        break
      case 'assistant/message':
        if (targetTurn !== null && event.data?.turn === targetTurn) {
          const step = event.data.step
          if (dirtySteps.has(step)) {
            dirtySteps.delete(step)
            break
          }
          for (const block of event.data?.message?.content ?? []) {
            if (block?.type === 'reasoning' && typeof block.text === 'string') {
              emitWholeBlock('thinking', block.text)
            } else if (block?.type === 'text' && typeof block.text === 'string') {
              emitWholeBlock('text', block.text)
            }
          }
        }
        break
      case 'turn/end': {
        if (targetTurn !== null && event.data?.turn === targetTurn) {
          const reason = event.data?.reason
          if (reason?.kind === 'error') {
            finish(typeof reason.error?.message === 'string' ? reason.error.message : 'DSH turn failed')
          } else {
            finish()
          }
        }
        if (currentTurn !== null && event.data?.turn === currentTurn) {
          currentTurn = null
        }
        break
      }
      default:
        break
    }
  }

  // Admit the prompt before switching to an SSE response so admission failures
  // can still be reported as ordinary JSON errors.
  try {
    await controller.prompt(
      {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      },
      abort.signal
    )
  } catch (error) {
    sendError(res, 409, errorMessage(error))
    return
  }

  res.writeHead(200, SSE_HEADERS)
  res.flushHeaders?.()
  write('message_start', {
    type: 'message_start',
    message: { id: randomUUID(), model: typeof body.model === 'string' ? body.model : 'dsh' },
  })
  /** Stop only the turn this bridge request started (never another surface's turn). */
  const cancelOurTurn = () => {
    if (targetTurn !== null && currentTurn === targetTurn && !finished) {
      try {
        void controller.cancel({ sessionId }).catch(() => {})
      } catch {
        // ignore
      }
    }
  }
  const onClose = () => {
    if (!finished) {
      cancelOurTurn()
      try {
        abort.abort()
      } catch {
        // ignore
      }
    }
  }
  res.on('close', onClose)

  const timeout = setTimeout(() => {
    if (!finished) {
      cancelOurTurn()
      finish('DSH reply timed out')
    }
  }, 10 * 60 * 1000)
  timeout.unref?.()

  try {
    const follow = controller.follow(
      {
        address: { kind: 'session', sessionId },
        assistantStream: true,
        maxMessages: 8,
      },
      abort.signal
    )
    for await (const frame of follow) {
      if (finished) {
        break
      }
      if (frame.type === 'snapshot') {
        // Only assistant chunks that began after this prompt belong to our reply.
        const active = frame.assistantStream?.activeAttempt
        if (active !== undefined && active.startedAfterSeq > startSeq) {
          attemptSteps.set(active.attemptId, active.step)
          dirtySteps.delete(active.step)
          replayStreamRecords(active.stream, active.step)
        }
        // Stream opening can already contain part (or all) of this turn when
        // the agent was fast. Process every record newer than the pre-prompt
        // cursor; records at/before it are history only.
        for (const record of frame.records ?? []) {
          const event = record?.event
          if (!isRecord(event)) {
            continue
          }
          if (typeof event.seq === 'number' && event.seq <= startSeq) {
            continue
          }
          handleEvent(event)
          if (finished) {
            break
          }
        }
        if (finished) {
          break
        }
        continue
      }
      if (frame.type === 'assistant-stream') {
        const streamFrame = frame.frame
        if (!isRecord(streamFrame)) {
          continue
        }
        if (streamFrame.type === 'start') {
          attemptSteps.set(streamFrame.attemptId, streamFrame.step)
          dirtySteps.delete(streamFrame.step)
        } else if (streamFrame.type === 'chunk') {
          handleChunk(streamFrame.chunk, attemptSteps.get(streamFrame.attemptId))
        } else if (streamFrame.type === 'end') {
          attemptSteps.delete(streamFrame.attemptId)
        }
        continue
      }
      if (frame.type === 'event') {
        if (frame.event.seq <= startSeq) {
          continue
        }
        handleEvent(frame.event)
      }
    }
    if (!finished) {
      finish(sawTurnStart ? undefined : 'DSH session produced no reply')
    }
  } catch (error) {
    if (!finished) {
      if (error?.name === 'AbortError') {
        try {
          res.end()
        } catch {
          // ignore
        }
        finished = true
      } else {
        finish(errorMessage(error))
      }
    }
  } finally {
    clearTimeout(timeout)
    res.off('close', onClose)
    if (!finished && !res.writableEnded) {
      try {
        res.end()
      } catch {
        // ignore
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const decodeSegment = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const dispatch = async (ctx, req, res) => {
  if (rejected(ctx, req, res)) {
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const rest = url.pathname.slice(BRIDGE_PATH.length) || '/'
  const segments = rest.split('/').filter((segment) => segment.length > 0).map(decodeSegment)
  const method = req.method ?? 'GET'

  try {
    if (segments.length === 1 && segments[0] === 'sessions' && method === 'GET') {
      await listSessions(ctx, req, res)
      return
    }
    if (segments.length === 2 && segments[0] === 'sessions' && method === 'GET') {
      await getSession(ctx, res, segments[1])
      return
    }
    if (segments.length === 3 && segments[0] === 'sessions' && segments[2] === 'prompt' && method === 'POST') {
      await promptSession(ctx, req, res, segments[1])
      return
    }
    if (segments.length === 3 && segments[0] === 'sessions' && segments[2] === 'rename' && method === 'POST') {
      await renameSession(ctx, req, res, segments[1])
      return
    }
    if (segments.length === 3 && segments[0] === 'sessions' && segments[2] === 'archive' && method === 'POST') {
      await archiveSession(ctx, res, segments[1])
      return
    }
    if (segments.length === 2 && segments[0] === 'files' && method === 'GET') {
      await serveAttachment(ctx, req, res, segments[1])
      return
    }
    sendError(res, 404, 'not found')
  } catch (error) {
    console.error('[dsh-chat-demo] bridge error:', errorMessage(error))
    if (!res.headersSent) {
      sendError(res, 500, errorMessage(error))
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}

export function registerDshBridge(ctx) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: BRIDGE_PATH,
        handler: (req, res) => dispatch(ctx, req, res),
      }),
    'chat-demo: DSH session bridge'
  )
}
