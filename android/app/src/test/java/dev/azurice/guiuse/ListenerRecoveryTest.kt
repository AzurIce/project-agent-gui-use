package dev.azurice.guiuse

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ListenerRecoveryTest {
    @Test
    fun authorizedButDisconnectedListenerRequestsRecoveryImmediately() {
        assertTrue(ListenerRecovery().shouldRequest(granted = true, connected = false, nowMs = 0))
    }

    @Test
    fun missingPermissionOrConnectedListenerNeverRequestsRebind() {
        val recovery = ListenerRecovery()
        assertFalse(recovery.shouldRequest(granted = false, connected = false, nowMs = 0))
        assertFalse(recovery.shouldRequest(granted = true, connected = true, nowMs = 0))
        assertFalse(recovery.shouldRequest(granted = false, connected = true, nowMs = 0))
    }

    @Test
    fun repeatedRequestsAreThrottledButRetryAfterTheInterval() {
        val recovery = ListenerRecovery()
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 100))
        assertFalse(recovery.shouldRequest(granted = true, connected = false, nowMs = 101))
        assertFalse(recovery.shouldRequest(granted = true, connected = false, nowMs = 30_099))
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 30_100))
    }

    @Test
    fun reconnectionAllowsImmediateRecoveryAfterAnotherDisconnect() {
        val recovery = ListenerRecovery()
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 100))
        assertFalse(recovery.shouldRequest(granted = true, connected = true, nowMs = 101))
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 102))
    }

    @Test
    fun revocationThenGrantAllowsImmediateRecovery() {
        val recovery = ListenerRecovery()
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 100))
        assertFalse(recovery.shouldRequest(granted = false, connected = false, nowMs = 101))
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 102))
    }

    @Test
    fun listenerConnectedCallbackResetsTheThrottle() {
        val recovery = ListenerRecovery()
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 100))
        recovery.reset()
        assertTrue(recovery.shouldRequest(granted = true, connected = false, nowMs = 101))
    }
}
