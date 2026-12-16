import type { ZcodeAppServerConnection } from '../../app-server/zcode-app-server-connection-types'

// The 2026-12-12 field wedge: a provider request the core never finishes owns the turn loop, so
// a queued `session/stop` is never processed and every later send is accepted and then silently
// ignored (the chat looks alive, answers nothing, reports nothing). The only recovery is a child
// restart: killing the app-server without a requested close lands on the crash-restart arm,
// which reopens the chat (resume) inside the 3-per-60s window. One request per connection — the
// crash arm's own attempt bound owns the rest.

const requested = new WeakSet<object>()

export function restartUnresponsiveZcodeRuntime(
  connection: Pick<ZcodeAppServerConnection, 'pid' | 'closed'>
): boolean {
  if (connection.closed || connection.pid === undefined || requested.has(connection)) {
    return false
  }
  requested.add(connection)
  try {
    process.kill(connection.pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}
