import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  agentSessionRefusedModelHiddenRows,
  agentSessionRefusedModels
} from '../../../../../../src/shared/agent-session/failures/agent-session-refused-models'
import {
  modelCliUpdateState,
  type OwnCliTooOld
} from '../../../../../../src/shared/agent-session/failures/agent-session-model-failure-words'
import {
  AGENT_CLI_UPDATE_CHAT_RUNTIME_CAPABILITY,
  type AgentCliUpdate
} from '../../../../../../src/shared/agent-launch/installation/agent-cli-update'
import {
  agentCliUpdateBusy,
  type AgentCliUpdateRun
} from '../../../../../../src/shared/agent-launch/installation/agent-cli-update-runs'
import type { NativeChatSettledTurns } from '../../../../../../src/shared/native-chat/transcript/turns/native-chat-turn-status'
import {
  structuredAgentTurnAnchors,
  type NativeChatTurnJournal
} from '../../../../../../src/shared/native-chat/transcript/turns/native-chat-turn-membership'
import { rowsBesideStreamedText } from '../../../../../../src/shared/agent-session/view/structured-agent-session-streamed-text-rows'
import { agentCliUpdateRun } from '../../../../host-screen/identity/updates/agent-cli-update-operations'
import {
  runHostAgentCliUpdate,
  useHostAgentCliUpdates
} from '../../../../host-screen/identity/updates/host-agent-cli-updates'
import { useRouteShown } from '../../../../navigation/route-shown'
import { triggerError } from '../../../../platform/haptics/haptics'
import { useOptionalRouteCapability } from '../../../../worktree/execution-hosts/use-route-capability'
import {
  useModelCliAnswer,
  useOwnModelCli
} from '../../input/session-options/use-mobile-model-cli-update'

// How long the host may take to carry the request on before the chat says to send a message.
const GOES_ON_WITHIN_MS = 4_000

const NO_IDS: ReadonlySet<string> = new Set()

/** The refusal a chat still waits on, as its row draws it. */
export type MobileRefusedModel = {
  /** The failed turn's row, or the message the agent never got. */
  rowId: string
  tooOld: OwnCliTooOld
  /** Set where the host carries the request on by itself. */
  goesOn?: 'turn' | 'unsent'
  updated: boolean
  offer: AgentCliUpdate | null
  run: AgentCliUpdateRun | null
  /** Null while there is nothing to start. */
  start: { disabled: boolean; onPress: () => void } | null
  sendAgain: { disabled: boolean; onPress: () => void } | null
}

/** What a chat shows of the models its Claude Code or Codex refused, and the turns that no longer say they failed. */
export function useMobileRefusedModel({
  journal,
  settledTurns,
  sessionId,
  modelCli,
  backgroundWork
}: {
  journal: NativeChatTurnJournal | null
  settledTurns: NativeChatSettledTurns | null
  sessionId: string | null
  modelCli: Parameters<typeof useOwnModelCli>[2]
  backgroundWork: boolean
}): {
  refused: MobileRefusedModel | null
  hiddenRows: ReadonlySet<string>
  settledTurns: NativeChatSettledTurns | null
} {
  const hostGoesOn = useOptionalRouteCapability(AGENT_CLI_UPDATE_CHAT_RUNTIME_CAPABILITY)
  const rows = journal ? rowsBesideStreamedText(journal.items) : null
  const submissions = journal?.submissions
  const latestTurn = journal?.latestTurn
  const models = useMemo(
    () => agentSessionRefusedModels(rows ?? [], submissions ?? []),
    [rows, submissions]
  )
  const hiddenRows = useMemo(() => {
    const ids = agentSessionRefusedModelHiddenRows(models)
    return ids.length > 0 ? new Set(ids) : NO_IDS
  }, [models])
  const { waiting, passed } = models
  const rowId = waiting?.rowId ?? null
  const agent = waiting?.tooOld.agent ?? null
  const chatId = hostGoesOn && agent === 'claude' ? sessionId : null

  const own = useOwnModelCli(agent, true, modelCli)
  const { cli, client, runKey } = own
  const host = useHostAgentCliUpdates(cli && runKey)
  const hostRun = (cli && host.runs[cli]) || null
  const busy = agentCliUpdateBusy({ run: hostRun })
  const { answer, refused, confirmed } = useModelCliAnswer(own, busy, useRouteShown())
  const state = waiting
    ? modelCliUpdateState(waiting.tooOld, {
        update: (refused && !busy ? null : answer?.offer) ?? null,
        installedVersion: answer?.installed,
        run: hostRun
      })
    : null
  // Said from a confirmed answer only, and kept while that is asked again.
  const [said, setSaid] = useState<string | null>(null)
  // The refusal this chat saw waiting on an older version; one opened after its update has none.
  const [sawOlder, setSawOlder] = useState<string | null>(null)
  const [resending, setResending] = useState<string | null>(null)
  const installed =
    rowId !== null && (confirmed ? state?.updated === true : said === rowId && !refused)
  if ((said === rowId && rowId !== null) !== installed) {
    setSaid(installed ? rowId : null)
  }
  if (rowId && confirmed && !installed && sawOlder !== rowId) {
    setSawOlder(rowId)
  } else if (sawOlder && installed && backgroundWork) {
    setSawOlder(null)
  }
  const landing = chatId !== null && installed && sawOlder === rowId
  useEffect(() => {
    if (landing) {
      const timer = setTimeout(() => setSawOlder(null), GOES_ON_WITHIN_MS)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [landing])

  const updated = installed && !landing
  const waitingTurn = waiting?.turnItemId
  const shownTurns = useMemo(() => {
    const quiet = hostGoesOn
      ? passed.flatMap((one) =>
          one.tooOld.agent === 'claude' && one.turnItemId ? [one.turnItemId] : []
        )
      : []
    if (chatId && updated && waitingTurn) {
      quiet.push(waitingTurn)
    }
    if (quiet.length === 0 || !rows || !settledTurns) {
      return settledTurns
    }
    const anchors = structuredAgentTurnAnchors(rows, submissions, latestTurn)
    const shown = new Map(settledTurns)
    for (const turn of quiet) {
      const anchor = anchors.get(turn)
      if (anchor && shown.get(anchor)) {
        shown.set(anchor, null)
      }
    }
    return shown
  }, [
    hostGoesOn,
    passed,
    chatId,
    updated,
    waitingTurn,
    rows,
    submissions,
    latestTurn,
    settledTurns
  ])

  const offer = state?.update ?? null
  const offered = offer?.runnable ? offer : null
  const start = useCallback(() => {
    if (client && confirmed && cli && offered) {
      void runHostAgentCliUpdate(runKey, client, cli, offered, chatId ?? undefined).then(
        (failed) => {
          if (failed) {
            triggerError()
          }
        }
      )
    }
  }, [client, confirmed, cli, offered, runKey, chatId])
  const messageId = waiting?.clientMessageId
  const sendAgain = useCallback(() => {
    if (!client || !chatId || !messageId) {
      return
    }
    setResending(rowId)
    void agentCliUpdateRun
      .request(
        client,
        { agent: 'claude', sessionId: chatId, retryMessageId: messageId },
        { timeoutMs: 30_000 }
      )
      .then((reply) => agentCliUpdateRun.interpret(reply).ok)
      .catch(() => false)
      .then((sent) => {
        if (!sent) {
          triggerError()
        }
        setTimeout(() => setResending(null), sent ? GOES_ON_WITHIN_MS : 0)
      })
  }, [client, chatId, messageId, rowId])

  // The update landed; the version it left is still being read, or the host is about to go on.
  const settling =
    landing ||
    (!hostRun && cli !== null && host.updated?.[cli] === true && !confirmed && own.online)
  const run = state?.run ?? null
  const view = useMemo(
    (): MobileRefusedModel | null =>
      waiting && {
        rowId: waiting.rowId,
        tooOld: waiting.tooOld,
        ...(chatId ? { goesOn: messageId ? ('unsent' as const) : ('turn' as const) } : {}),
        updated,
        offer,
        run: settling ? { phase: 'running' } : run,
        start: offered || landing ? { disabled: !confirmed || landing, onPress: start } : null,
        sendAgain:
          chatId && messageId && !backgroundWork
            ? { disabled: !own.online || resending === rowId, onPress: sendAgain }
            : null
      },
    [
      waiting,
      chatId,
      messageId,
      updated,
      offer,
      settling,
      run,
      offered,
      landing,
      confirmed,
      start,
      backgroundWork,
      own.online,
      resending,
      rowId,
      sendAgain
    ]
  )
  return { refused: view, hiddenRows, settledTurns: shownTurns }
}
