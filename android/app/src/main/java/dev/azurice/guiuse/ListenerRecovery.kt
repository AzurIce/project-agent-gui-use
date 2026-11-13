package dev.azurice.guiuse

/** Throttle rebind requests while waiting for the system to connect an authorized listener. */
internal class ListenerRecovery(private val retryIntervalMs: Long = 30_000) {
    private var lastRequest: Long? = null

    fun shouldRequest(granted: Boolean, connected: Boolean, nowMs: Long): Boolean {
        if (!granted || connected) {
            reset()
            return false
        }
        val previous = lastRequest
        if (previous != null && nowMs - previous < retryIntervalMs) return false
        lastRequest = nowMs
        return true
    }

    fun reset() { lastRequest = null }
}
