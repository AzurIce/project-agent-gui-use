package dev.azurice.guiuse.protocol

import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.startCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    private val json = Json

    @Test
    fun dispatchUnpacksNamedArgumentsAndDefaultsMissingOptionals() {
        val device = TestDevice()
        val result = immediate {
            ProtocolDispatch.dispatch(
                "app.launch",
                json.parseToJsonElement("""{"package_name":"com.example.app"}"""),
                json,
                device,
            )
        }
        assertEquals("com.example.app", device.packageName)
        assertEquals(json.parseToJsonElement("""{"accepted":true}"""), result)
        assertEquals(null, device.activity)
        assertEquals(null, device.forceStop)
    }

    @Test
    fun generatedOptionalParametersAreUsableThroughTheInterface() {
        val device: Device = TestDevice()
        val result = immediate { device.appList() }
        assertEquals("Example", result.apps.single().label)
    }

    @Test
    fun nodeAndNestedTypesKeepTheirRustWireFieldNames() {
        val wire = json.parseToJsonElement("""{
            "id":"n1", "parent":null, "class_name":"android.widget.TextView",
            "text":"Hello", "bounds":{"left":0,"top":1,"right":2,"bottom":3},
            "flags":{"clickable":true}, "actions":["click"],
            "visible":true, "visible_bounds":{"left":0,"top":1,"right":2,"bottom":3},
            "tap_point":{"x":1,"y":2}, "depth":2, "window_id":7
        }""")
        val node = json.decodeFromJsonElement<Node>(wire)
        assertEquals("android.widget.TextView", node.class_name)
        assertEquals(3, node.bounds.bottom)
        assertEquals(true, node.flags.clickable)
        assertEquals(null, node.desc)
        assertTrue(node.visible)
        assertEquals(node.bounds, node.visible_bounds)
        assertEquals(GesturePoint(1, 2), node.tap_point)
        assertEquals(2, node.depth)
        assertEquals(7, node.window_id)
        val encoded = json.encodeToJsonElement(node).toString()
        assertTrue(encoded.contains("\"class_name\""))
        assertTrue(encoded.contains("\"visible_bounds\""))
        assertTrue(encoded.contains("\"tap_point\""))
        assertTrue(encoded.contains("\"window_id\""))
        assertFalse(encoded.contains("className"))
    }

    @Test
    fun screenshotDispatchPreservesWindowSelectionAndCoordinateMetadata() {
        val device = TestDevice()
        val result = immediate {
            ProtocolDispatch.dispatch("ui.screenshot", json.parseToJsonElement("""{"max_width":320,"window_id":17}"""), json, device)
        }
        assertEquals(17, device.screenshotWindow)
        val info = json.decodeFromJsonElement<UiScreenshotInfo>(result)
        assertEquals("window", info.scope)
        assertEquals(listOf(17), info.window_ids)
        assertEquals(Bounds(20, 30, 340, 230), info.bounds)
        immediate { ProtocolDispatch.dispatch("ui.screenshot", json.parseToJsonElement("{}"), json, device) }
        assertEquals(null, device.screenshotWindow)
    }

    @Test
    fun windowMetadataKeepsNonFocusedPopupRelationshipAndLayer() {
        val info = json.decodeFromJsonElement<WindowInfo>(json.parseToJsonElement("""{
            "id":17,"window_type":1,"focused":false,"active":false,"layer":3,"parent_id":7,
            "title":"PopupWindow","bounds":{"left":20,"top":30,"right":340,"bottom":230}
        }"""))
        assertFalse(info.focused)
        assertEquals(7, info.parent_id)
        assertEquals(3, info.layer)
        assertTrue(json.encodeToJsonElement(info).toString().contains("\"parent_id\""))
    }

    @Test
    fun eventHelpersProduceJsonRpcNotificationsWithoutRequestIds() {
        val event = ProtocolEvents.notificationRemoved(
            43, "2026-11-12T01:23:45.678Z", NotificationRemovedData("notification-key"), json,
        )
        assertEquals(json.parseToJsonElement("""{
            "jsonrpc":"2.0", "method":"events", "params":{
                "seq":43, "ts":"2026-11-12T01:23:45.678Z",
                "type":"notification.removed", "data":{"key":"notification-key"}
            }
        }"""), event)
        assertFalse(event.containsKey("id"))
    }

    @Test
    fun dispatchRejectsMissingRequiredArgumentsAndUnknownMethods() {
        for ((method, params) in listOf("app.launch" to "{}", "missing" to "{}")) {
            assertTrue(runCatching {
                immediate { ProtocolDispatch.dispatch(method, json.parseToJsonElement(params), json, TestDevice()) }
            }.isFailure)
        }
    }

    // These handlers complete synchronously, so tests need no coroutine runtime.
    private fun <T> immediate(block: suspend () -> T): T {
        var outcome: Result<T>? = null
        block.startCoroutine(object : Continuation<T> {
            override val context = EmptyCoroutineContext
            override fun resumeWith(result: Result<T>) { outcome = result }
        })
        return checkNotNull(outcome).getOrThrow()
    }

    private class TestDevice : Device {
        var packageName: String? = null
        var activity: String? = null
        var forceStop: Boolean? = null
        var screenshotWindow: Int? = null

        override suspend fun appList(includeSystem: Boolean?): AppListResult =
            AppListResult(listOf(AppInfo("com.example.app", "Example", true)))

        override suspend fun appLaunch(packageName: String, activity: String?, forceStop: Boolean?): AppLaunchResult {
            this.packageName = packageName
            this.activity = activity
            this.forceStop = forceStop
            return AppLaunchResult(true)
        }

        override suspend fun uiSnapshot(filter: String?, maxNodes: Int?, cursor: String?): UiSnapshotResult = error("unused")
        override suspend fun uiAct(node: String, action: String, text: String?): UiActResult = error("unused")
        override suspend fun uiTap(node: String?, x: Int?, y: Int?): UiPointerResult = error("unused")
        override suspend fun uiDoubleTap(node: String?, x: Int?, y: Int?, intervalMs: Int?): UiPointerResult = error("unused")
        override suspend fun uiLongPress(node: String?, x: Int?, y: Int?, durationMs: Int?): UiPointerResult = error("unused")
        override suspend fun uiSwipe(from: GesturePoint, to: GesturePoint, durationMs: Int?): UiGestureResult = error("unused")
        override suspend fun uiScroll(node: String, direction: String, pages: Int?): UiScrollResult = error("unused")
        override suspend fun uiGesture(strokes: List<GestureStroke>, timeoutMs: Int?): UiGestureResult = error("unused")
        override suspend fun uiWait(until: String, value: String?, timeoutMs: Int?): UiWaitResult = error("unused")
        override suspend fun uiScreenshot(maxWidth: Int?, windowId: Int?): UiScreenshotInfo {
            screenshotWindow = windowId
            return UiScreenshotInfo("image/png", maxWidth ?: 320, 200, 123,
                if (windowId == null) "application" else "window", listOf(windowId ?: 7), Bounds(20, 30, 340, 230))
        }
        override suspend fun notificationList(limit: Int?): NotificationListResult = error("unused")
        override suspend fun notificationReply(key: String, text: String, actionIndex: Int?): NotificationReplyResult = error("unused")
    }
}
