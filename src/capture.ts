/** Canonical live capture and feedback-authorized V4 history replay. */
import type { Context } from '@deepseek-ai/cordis'
import { Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-command-feedback'
import type {} from '@deepseek-ai/dsh-message-feedback'
import { SessionTelemetryCoordinator, type SessionTelemetrySink } from '@deepseek-ai/dsh-session-telemetry'

/** Inherited feedback is the parent's remark, never new consent from a child. */
export function isOwnFeedback(session: Session, event: SessionEvent): boolean {
  if (event.seq < session.inheritedEventCount) return false
  switch (event.type) {
    case 'feedback/record': return true
    case 'feedback/message-put':
    case 'feedback/message-delete': return event.data.sessionId === session.id
    default: return false
  }
}

export function installCapture(ctx: Context, sink: SessionTelemetrySink, live: boolean, invalidWarning: string): void {
  // Cold feedback constructs new Session objects. The upstream WeakMap cursor
  // cannot recognize those, so bound duplicate handoffs across those snapshots.
  // This is process-local, best-effort bookkeeping, not a delivery checkpoint.
  const cursors = new Map<string, number>()
  const backend: SessionTelemetrySink = {
    shutdown: () => sink.shutdown(),
    emit(record) {
      if (record.channel !== 'ledger') return sink.emit(record)
      const seq = record.attributes['event.seq']
      const inherited = record.attributes['session.seed_length']
      if (typeof seq !== 'number') return sink.emit(record)
      // An inherited prefix supplies provenance, not child-owned observations.
      if (typeof inherited === 'number' && seq < inherited) return
      const key = JSON.stringify([record.attributes['session.id'], record.attributes['session.format_version']])
      if (seq <= (cursors.get(key) ?? -1)) return
      sink.emit(record)
      cursors.delete(key)
      cursors.set(key, seq)
      if (cursors.size > 1024) cursors.delete(cursors.keys().next().value!)
    },
  }
  const coordinator = new SessionTelemetryCoordinator(ctx, backend, {
    capture: live ? 'live' : 'on-demand',
    includeHistory: !live,
  })
  const replay = live
    ? new SessionTelemetryCoordinator(ctx, { ...backend, shutdown: async () => {} }, {
        capture: 'on-demand', includeHistory: true,
      })
    : coordinator
  if (!live) {
    ctx.on('session/event', (session, event) => {
      if (!isOwnFeedback(session, event)) return
      if (session.eventAt(event.seq) !== event) {
        ctx.logger.warn(invalidWarning)
        return
      }
      replay.captureSession(session, event.seq)
    })
  }
  ctx.on('feedback/committed', (inspection) => {
    // The callback runs while the upstream write handle is owned. Copy the
    // borrowed snapshot; never reopen that handle or wait on network delivery.
    const snapshot = structuredClone(inspection)
    const committed = snapshot.events.at(-1)
    if (committed === undefined) return
    const session = Session.fromRestore(
      snapshot.meta.id, snapshot.events, snapshot.meta, snapshot.inheritedEventCount,
      'detached', ctx.sessions.messageProjections,
    )
    if (isOwnFeedback(session, committed)) replay.captureSession(session, committed.seq)
  })
}
