// A forked helper can fail before exec even while the parent and its UI keep working.
export function processFailures() {
  const streams = new Map()
  let reason
  return {
    observe(stream, text) {
      if (reason) return
      const chunk = (streams.get(stream) ?? '') + text
      if (
        /\bFATAL:|\b(?:SIGTRAP|SIGABRT|SIGSEGV)\b|crashed on child side of fork|\bCheck failed:/.test(
          chunk
        )
      )
        reason = 'Fatal Chromium or child-process failure'
      if (
        /crashpad_handler[^\n]*(?:not permitted|denied|no such file)|\[crash-reporting\] Crashpad start failed|crashpad[^\n]*ReadExactly: expected/i.test(
          chunk
        )
      )
        reason = 'Crashpad could not start'
      streams.set(stream, chunk.slice(-2048))
    },
    get reason() {
      return reason
    }
  }
}
