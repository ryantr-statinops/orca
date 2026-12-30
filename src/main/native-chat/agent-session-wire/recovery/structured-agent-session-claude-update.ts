import { track } from '../../../telemetry/client'
import {
  AGENT_SESSION_RESTART_CONTINUATION_NOTE,
  AGENT_SESSION_UPDATE_NOTES
} from '#shared/agent-session/lifecycle/stopping/agent-session-restart-continuation'
import { RESTART_CONTINUATION_ROW_PREFIX } from '#shared/agent-session/lifecycle/stopping/agent-session-stop-row-identity'
import { AGENT_JOURNAL_THREAD_SCOPE } from '#shared/agent-session/journal/agent-session-journal-types'
import type { AgentJournalMessageItem } from '#shared/agent-session/journal/agent-session-journal-types'
import type { AgentSessionJournal } from '../../agent-session-journal/store/journal-store'
import { randomUUID } from 'node:crypto'
import { hasReachedAppVersion } from '#shared/app-lifecycle/identity/app-version'
import { createStructuredAgentSessionOperationId } from '#shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { structuredAgentSessionMessageSendMutation } from '#shared/agent-session/requests/structured-agent-session-send-mutation'
import type { AgentCliUpdateRunResult } from '#shared/agent-launch/installation/agent-cli-update'
import {
  continuationDeps,
  RestartContinuationSupersededError,
  startStructuredAgentSessionContinuation,
  type StructuredAgentSessionContinuationDeps,
  type StructuredAgentSessionContinuationHost
} from './structured-agent-session-restart-continuation'

// Idle Stop writes no journal row. Concurrent presses share its cancellation boundary.
export const claudeUpdatePresses = new WeakMap<AgentSessionJournal, symbol>()

// The refused message last counted, so presses from two devices count once.
const counted = new WeakMap<AgentSessionJournal, string>()

const count = (after_update: 'went_on' | 'could_not' | 'skipped'): void => {
  try {
    track('claude_added_model_refused', { after_update })
  } catch {
    // Telemetry never breaks the follow-up.
  }
}

export async function continueAfterClaudeUpdate(
  host: StructuredAgentSessionContinuationHost,
  sessionId: string,
  available: () => boolean,
  update: Promise<AgentCliUpdateRunResult>,
  retry?: string
) {
  const journal = host.sessions.get(sessionId)?.journal
  if (!journal) {
    return
  }
  const openAtPress = available()
  const press = claudeUpdatePresses.get(journal) ?? Symbol()
  claudeUpdatePresses.set(journal, press)
  const target = await journal.reads.claudeUpdate()
  if (!target || (retry && (target.turnItemId || retry !== target.submission.clientMessageId))) {
    return
  }
  const { submission, turnItemId, returnedCard: card, minimum } = target
  const result = await update
  if (!result.ok || !result.version || !hasReachedAppVersion(result.version, minimum)) {
    return
  }
  const admitting = () => {
    if (
      !openAtPress ||
      claudeUpdatePresses.get(journal) !== press ||
      host.sessions.get(sessionId)?.journal !== journal ||
      !available()
    ) {
      throw new RestartContinuationSupersededError()
    }
  }
  const beforeRun = async () => {
    admitting()
    const latest = await journal.reads.claudeUpdate()
    if (
      latest?.submission.clientMessageId !== submission.clientMessageId ||
      latest.turnItemId !== turnItemId
    ) {
      throw new RestartContinuationSupersededError()
    }
    counted.set(journal, submission.clientMessageId)
    if (turnItemId) {
      // Just before the request itself, so nothing about the reply is ever drawn first.
      await row.save(AGENT_SESSION_RESTART_CONTINUATION_NOTE).catch(() => undefined)
    }
  }
  const clientOperationId = createStructuredAgentSessionOperationId(randomUUID, host.now())
  const row = updateNoteRow(host, journal, sessionId, clientOperationId)
  const send = (body: AgentJournalMessageItem) =>
    host.send({
      ...structuredAgentSessionMessageSendMutation({
        sessionId,
        clientOperationId,
        expectedRuntimeFence: host.conversationFence(sessionId),
        body,
        options: submission.options,
        targetSelection: submission.targetSelection,
        failedTurnContinuationOfTurnItemId: turnItemId
      }),
      continuation: true,
      admitting,
      beforeRun,
      ...(turnItemId ? {} : { personsMessage: true as const })
    })
  const goOn = async (): Promise<boolean | null> => {
    admitting()
    if (!turnItemId) {
      const body = card?.body ?? (await journal.reads.submissionBody(submission.clientMessageId))
      if (!body || body.from || body.origin || body.command) {
        return null
      }
      // Admission takes the card in the same write, so a Send pressed on it cannot send it twice.
      const carriedCards = card && [{ messageId: card.messageId, fingerprint: card.fingerprint }]
      return (await send({ ...body, carriedCards })).ok
    }
    const deps: StructuredAgentSessionContinuationDeps = {
      ...continuationDeps(host, async () => true),
      send: ({ body }) => send(body),
      note: (_id, text, tone) => row.save(text, tone),
      liftRestartHold: async () => {}
    }
    const started = await startStructuredAgentSessionContinuation(
      deps,
      sessionId,
      { claudeUpdate: true },
      clientOperationId
    )
    const outcome = 'verdict' in started ? await started.verdict() : started.done
    if (
      outcome?.rejectedMessageId &&
      deps.startFailureSaved(sessionId, outcome.rejectedMessageId)
    ) {
      await row.remove()
    }
    return outcome?.outcome === 'continued'
  }
  try {
    const wentOn = await goOn()
    count(wentOn === null ? 'skipped' : wentOn ? 'went_on' : 'could_not')
  } catch (error) {
    if (!(error instanceof RestartContinuationSupersededError)) {
      count('could_not')
    } else if (row.saved()) {
      await row.remove()
      count('skipped')
    } else if (counted.get(journal) !== submission.clientMessageId) {
      counted.set(journal, submission.clientMessageId)
      count('skipped')
    }
    throw error
  }
}

/** One row per press: saved with the request, rewritten if it fails, gone when the chat already says why. */
function updateNoteRow(
  host: StructuredAgentSessionContinuationHost,
  journal: AgentSessionJournal,
  sessionId: string,
  continuationId: string
) {
  const identity = {
    provider: 'orca' as const,
    clientMessageId: `${RESTART_CONTINUATION_ROW_PREFIX}claude-update:${sessionId}:${continuationId}`
  }
  let saved: string | null = null
  const save = async (note: string, tone?: 'error' | 'warning'): Promise<void> => {
    const fence = host.conversationFence(sessionId)
    if (fence === null || saved === note) {
      return
    }
    await journal.appendItem(
      identity,
      {
        kind: 'status',
        text: AGENT_SESSION_UPDATE_NOTES.get(note) ?? note,
        ...(tone ? { tone } : {})
      },
      { fence, turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
    saved = note
  }
  const remove = async (): Promise<void> => {
    const fence = host.conversationFence(sessionId)
    if (saved !== null && fence !== null) {
      await journal.appendTombstone(identity, { fence })
    }
  }
  return { save, remove, saved: () => saved !== null }
}
