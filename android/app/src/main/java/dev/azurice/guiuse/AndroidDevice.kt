@file:Suppress("DEPRECATION")

package dev.azurice.guiuse

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Display
import android.view.WindowManager
import android.view.ViewConfiguration
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import dev.azurice.guiuse.protocol.*
import java.io.ByteArrayOutputStream
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class RequestFrame : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<RequestFrame>
    var binary: ByteArray? = null
}

class AndroidDevice(private val context: Context) : Device {
    private val policy = SafetyPolicy(context)
    private val cached = mutableMapOf<String, AccessibilityNodeInfo>()
    private var generation = 0
    private var snapshotWindow = -1
    private var snapshotData: UiSnapshotResult? = null
    private var snapshotFilter = "visible"
    private var snapshotPageSize = 800

    private data class ObservedWindow(val root: AccessibilityNodeInfo, val info: WindowInfo)
    private class WindowSet(val primary: Int, val packageName: String, val entries: List<ObservedWindow>) : AutoCloseable {
        override fun close() { entries.forEach { it.root.recycle() } }
        val signature get() = entries.map { it.info }
    }

    // Focus/activity/title events do not alter captured pixels or a window's identity.
    // Compare topology, stacking and geometry; primary focus/package are checked separately.
    private fun windowLayout(windows: List<WindowInfo>) = windows.map { it.copy(focused = false, active = false, title = null) }

    /** Only windows related to the foreground root, with package and safety checks on every root. */
    private fun observeWindows(): WindowSet {
        val primary = root()
        val packageName = primary.packageName?.toString() ?: ""
        val candidates = mutableListOf(ObservedWindow(primary, windowInfo(primary, screen())))
        try {
            val windows = service().windows
            try {
                for (window in windows) {
                    if (window.type != AccessibilityWindowInfo.TYPE_APPLICATION || window.id == primary.windowId) continue
                    val candidate = window.root ?: continue
                    if (candidate.packageName?.toString() != packageName) { candidate.recycle(); continue }
                    candidates.add(ObservedWindow(candidate, windowInfo(candidate, screen())))
                }
            } finally { windows.forEach { it.recycle() } }
            val ids = WindowRelations.related(primary.windowId, packageName,
                candidates.map { WindowRelations.Entry(it.info.id, it.info.parent_id, packageName) })
            val selected = candidates.filter { it.info.id in ids }.sortedByDescending { it.info.layer }
            // root() already inspected the primary; inspect every additional window too.
            selected.filter { it.info.id != primary.windowId }.forEach { policy.requireSafeRoot(it.root) }
            candidates.filter { it.info.id !in ids }.forEach { it.root.recycle() }
            return WindowSet(primary.windowId, packageName, selected)
        } catch (error: Exception) { candidates.forEach { it.root.recycle() }; throw error }
    }

    private fun checkedTarget(node: String, windows: WindowSet): AccessibilityNodeInfo {
        val target = cached[node] ?: throw DeviceRpcException(2001, "Node is not part of the current snapshot")
        if (windows.primary != snapshotWindow || snapshotData?.package_name != windows.packageName ||
            windows.entries.none { it.info.id == target.windowId } || !target.refresh())
            throw DeviceRpcException(2001, "Node window is stale; capture a new snapshot")
        if (target.isPassword) throw DeviceRpcException(2003, "Password field is blocked")
        return target
    }

    fun clearNodes() {
        cached.values.forEach { it.recycle() }
        cached.clear()
        snapshotData = null
    }

    private fun service(): DeviceService = AgentRuntime.accessibility
        ?.also { it.invalidateSnapshot = ::clearNodes }
        ?: throw DeviceRpcException(2005, if (DeviceService.isAccessGranted(context))
            "Accessibility is enabled but its service is not connected; check background restrictions or reconnect it in system settings"
            else "Accessibility permission is not enabled")

    private fun notifications(): NotificationService {
        if (!NotificationService.isAccessGranted(context)) throw DeviceRpcException(2005, "Notification access is not enabled")
        AgentRuntime.notifications?.let { return it }
        NotificationService.ensureConnected(context)
        throw DeviceRpcException(2005, "Notification access is granted but its listener is not connected; reconnection requested, retry shortly")
    }

    private fun root(): AccessibilityNodeInfo {
        val root = service().applicationRoot() ?: throw DeviceRpcException(2005, "No accessible active window")
        try { policy.requireSafeRoot(root) }
        catch (error: Exception) { root.recycle(); throw error }
        return root
    }

    override suspend fun appList(includeSystem: Boolean?): AppListResult {
        val pm = context.packageManager
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val apps = pm.queryIntentActivities(launcher, 0).map { it.activityInfo.applicationInfo }
            .distinctBy { it.packageName }
            .filter { includeSystem == true || it.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0 }
            .map { AppInfo(it.packageName, pm.getApplicationLabel(it).toString(), true) }
            .sortedBy { it.package_name }
        return AppListResult(apps)
    }

    override suspend fun appLaunch(packageName: String, activity: String?, forceStop: Boolean?): AppLaunchResult {
        policy.requirePackage(packageName)
        if (forceStop == true) throw DeviceRpcException(2002, "Force-stop requires privileges unavailable to an Android application")
        val intent = if (activity == null) context.packageManager.getLaunchIntentForPackage(packageName)
        else Intent().setComponent(ComponentName(packageName, if (activity.startsWith('.')) packageName + activity else activity))
        if (intent == null || intent.resolveActivity(context.packageManager) == null) throw DeviceRpcException(2006, "No launchable activity")
        AgentRuntime.lastUiEvent = SystemClock.uptimeMillis()
        try { context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        catch (_: android.content.ActivityNotFoundException) { throw DeviceRpcException(2006, "Activity is unavailable") }
        return AppLaunchResult(true)
    }

    private fun screen(): ScreenInfo {
        val metrics = android.util.DisplayMetrics()
        context.getSystemService(WindowManager::class.java).defaultDisplay.getRealMetrics(metrics)
        return ScreenInfo(metrics.widthPixels, metrics.heightPixels)
    }

    private fun windowInfo(root: AccessibilityNodeInfo, screen: ScreenInfo): WindowInfo {
        val rect = Rect()
        val window = root.window
        val type: Int
        val focused: Boolean
        val layer: Int
        val active: Boolean
        val parentId: Int?
        val title: String?
        try {
            if (window != null) window.getBoundsInScreen(rect) else root.getBoundsInScreen(rect)
            type = window?.type ?: 1
            focused = window?.isFocused ?: root.isFocused
            layer = window?.layer ?: 0
            active = window?.isActive ?: true
            parentId = window?.parent?.let { try { it.id } finally { it.recycle() } }
            title = window?.title?.toString()
        } finally { window?.recycle() }
        val clipped = UiGeometry.intersect(Bounds(rect.left, rect.top, rect.right, rect.bottom), Bounds(0, 0, screen.width, screen.height))
            ?: Bounds(0, 0, 0, 0)
        return WindowInfo(root.windowId, type, focused, clipped, layer, active, parentId, title)
    }

    private fun page(data: UiSnapshotResult, offset: Int, limit: Int): UiSnapshotResult {
        if (offset !in 0..data.nodes.size) throw DeviceRpcException(-32602, "Invalid cursor offset")
        val end = minOf(offset + limit, data.nodes.size)
        val next = if (end < data.nodes.size) "$generation:$end" else null
        val reasons = data.truncation_reasons + if (next != null) listOf("page_size") else emptyList()
        return data.copy(nodes = data.nodes.subList(offset, end), next = next, truncated = reasons.isNotEmpty(), truncation_reasons = reasons)
    }

    override suspend fun uiSnapshot(filter: String?, maxNodes: Int?, cursor: String?): UiSnapshotResult {
        val mode = filter ?: if (cursor != null) snapshotFilter else "visible"
        if (mode !in setOf("actionable", "all", "visible", "editable", "scrollable", "has_text")) throw DeviceRpcException(-32602, "filter must be actionable/all/visible/editable/scrollable/has_text")
        val limit = maxNodes ?: if (cursor != null) snapshotPageSize else 800
        if (limit !in 1..10000) throw DeviceRpcException(-32602, "max_nodes must be between 1 and 10000")
        if (cursor != null) {
            val parts = cursor.split(':')
            if (parts.size != 2 || parts[0].toIntOrNull() != generation || mode != snapshotFilter) throw DeviceRpcException(2001, "Snapshot cursor is stale or filter changed; capture a new snapshot")
            val data = snapshotData ?: throw DeviceRpcException(2001, "Snapshot cursor is stale; capture a new snapshot")
            observeWindows().use { current ->
                if (current.primary != snapshotWindow || current.packageName != data.package_name || windowLayout(current.signature) != windowLayout(data.windows))
                    throw DeviceRpcException(2001, "Window set changed; capture a new snapshot")
            }
            return page(data, parts[1].toIntOrNull() ?: throw DeviceRpcException(-32602, "Invalid cursor offset"), limit)
        }
        return observeWindows().use { captureSnapshot(it, mode, limit) }
    }

    private fun captureSnapshot(observed: WindowSet, mode: String, limit: Int): UiSnapshotResult {
        clearNodes()
        generation += 1
        snapshotWindow = observed.primary
        val packageName = observed.packageName
        val display = screen()
        val window = observed.entries.first { it.info.id == observed.primary }.info
        val byWindow = observed.entries.associate { it.info.id to it.info }
        data class Pending(val node: AccessibilityNodeInfo, val parent: String?, val depth: Int)
        val stack = java.util.ArrayDeque<Pending>()
        observed.entries.asReversed().forEach { stack.add(Pending(AccessibilityNodeInfo.obtain(it.root), null, 0)) }
        val result = mutableListOf<Node>()
        var inspected = 0
        var textBudget = 500000
        val reasons = linkedSetOf<String>()
        try {
            while (stack.isNotEmpty()) {
                val (node, parent, depth) = stack.removeLast()
                if (node.isPassword) {
                    node.recycle(); clearNodes()
                    throw DeviceRpcException(2003, "Password field appeared during snapshot")
                }
                inspected += 1
                if (inspected > 10000 || result.size >= 10000) {
                    node.recycle(); reasons.add("node_limit"); break
                }
                if (depth > 128) { node.recycle(); reasons.add("depth_limit"); continue }
                val bounds = Rect().also(node::getBoundsInScreen).let { Bounds(it.left, it.top, it.right, it.bottom) }
                val nodeWindow = byWindow.getValue(node.windowId)
                val visibleBounds = if (node.isVisibleToUser) UiGeometry.intersect(bounds, nodeWindow.bounds) else null
                val center = visibleBounds?.let(UiGeometry::center)
                val safePoint = if (node.isEnabled && center != null && observed.entries.none {
                    it.info.layer > nodeWindow.layer && UiGeometry.contains(it.info.bounds, center)
                }) center else null
                val visible = visibleBounds != null
                val emitted = when (mode) {
                    "all" -> true
                    "visible" -> visible
                    "editable" -> visible && node.isEditable
                    "scrollable" -> visible && node.isScrollable
                    "has_text" -> visible && (!node.text.isNullOrEmpty() || !node.contentDescription.isNullOrEmpty())
                    else -> visible && (node.isClickable || node.isEditable || node.isScrollable || node.isCheckable || node.isFocusable)
                }
                val id = if (emitted) "s$generation-n${result.size}" else parent
                if (emitted) {
                    val text = node.text?.toString()?.take(minOf(16384, textBudget))
                    textBudget -= text?.length ?: 0
                    val description = node.contentDescription?.toString()?.take(minOf(16384, textBudget))
                    textBudget -= description?.length ?: 0
                    if ((node.text?.length ?: 0) > (text?.length ?: 0) || (node.contentDescription?.length ?: 0) > (description?.length ?: 0)) reasons.add("text_limit")
                    result.add(Node(id!!, parent, node.className?.toString() ?: "",
                        text, description, node.viewIdResourceName,
                        bounds,
                        NodeFlags(node.isClickable, node.isEditable, node.isScrollable, node.isCheckable, node.isEnabled, node.isFocused, node.isSelected, node.isChecked),
                        supportedActions(node), visible, visibleBounds, safePoint, depth, nodeWindow.id))
                    cached[id] = node
                }
                for (index in node.childCount - 1 downTo 0) node.getChild(index)?.let { stack.add(Pending(it, id, depth + 1)) }
                if (!emitted) node.recycle()
            }
        } finally { stack.forEach { it.node.recycle() } }
        val hint = AgentRuntime.activityName
        val activity = if (runCatching { context.packageManager.getActivityInfo(ComponentName(packageName, hint), 0) }.isSuccess) hint else ""
        val data = UiSnapshotResult(AgentRuntime.sequence, packageName, activity, reasons.isNotEmpty(), result,
            display, window, observed.signature, hint, false, null, reasons.toList())
        snapshotData = data; snapshotFilter = mode; snapshotPageSize = limit
        return page(data, 0, limit)
    }

    private fun supportedActions(node: AccessibilityNodeInfo): List<String> = node.actionList.mapNotNull { action ->
        actions.entries.firstOrNull { it.value == action.id }?.key
    }.let { if (node.isEditable && "set_text" in it) it + "clear_text" else it }

    override suspend fun uiAct(node: String, action: String, text: String?): UiActResult {
        return observeWindows().use { windows ->
            val target = checkedTarget(node, windows)
            val actionId = if (action == "clear_text") AccessibilityNodeInfo.ACTION_SET_TEXT else actions[action]
            if (actionId == null || action !in supportedActions(target)) throw DeviceRpcException(2002, "Node does not support this action")
            val arguments = Bundle()
            if (actionId == AccessibilityNodeInfo.ACTION_SET_TEXT) {
                val value = if (action == "clear_text") "" else text ?: throw DeviceRpcException(-32602, "set_text requires text")
                if (value.length > 32768) throw DeviceRpcException(-32602, "Text is too long")
                arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
            }
            AgentRuntime.lastUiEvent = SystemClock.uptimeMillis()
            val accepted = target.performAction(actionId, arguments)
            UiActResult(accepted, accepted)
        }
    }

    private fun pointer(node: String?, x: Int?, y: Int?): GesturePoint {
        if ((node != null && (x != null || y != null)) || (node == null && (x == null || y == null)))
            throw DeviceRpcException(-32602, "Provide either node OR both integer x and y")
        return observeWindows().use { windows ->
            val window = windows.entries.first { it.info.id == windows.primary }.info
            val point = if (node != null) {
                val target = checkedTarget(node, windows)
                if (!target.isVisibleToUser || !target.isEnabled) throw DeviceRpcException(2002, "Node must be visible and enabled")
                val b = Rect().also(target::getBoundsInScreen)
                val targetWindow = windows.entries.first { it.info.id == target.windowId }.info
                val center = UiGeometry.intersect(Bounds(b.left, b.top, b.right, b.bottom), targetWindow.bounds)?.let(UiGeometry::center)
                    ?: throw DeviceRpcException(2002, "Node has no visible nonempty bounds")
                if (windows.entries.any { it.info.layer > targetWindow.layer && UiGeometry.contains(it.info.bounds, center) })
                    throw DeviceRpcException(2002, "Node center is covered by another application window; target the popup instead")
                center
            } else GesturePoint(x!!, y!!)
            if (!UiGeometry.contains(window.bounds, point)) throw DeviceRpcException(-32602, "Point must be inside the screen and current application window")
            point
        }
    }

    override suspend fun uiTap(node: String?, x: Int?, y: Int?): UiPointerResult {
        val point = pointer(node, x, y)
        val result = uiGesture(listOf(GestureStroke(listOf(point), 0, 50)), null)
        return UiPointerResult(result.performed, node, point)
    }

    override suspend fun uiDoubleTap(node: String?, x: Int?, y: Int?, intervalMs: Int?): UiPointerResult {
        val point = pointer(node, x, y)
        val result = uiGesture(UiGeometry.doubleTap(point, intervalMs ?: 120), null)
        return UiPointerResult(result.performed, node, point)
    }

    override suspend fun uiLongPress(node: String?, x: Int?, y: Int?, durationMs: Int?): UiPointerResult {
        val duration = durationMs ?: maxOf(700, ViewConfiguration.getLongPressTimeout() + 100)
        if (duration !in 400..10000) throw DeviceRpcException(-32602, "duration_ms must be 400..10000")
        val point = pointer(node, x, y)
        val result = uiGesture(listOf(GestureStroke(listOf(point), 0, duration)), null)
        return UiPointerResult(result.performed, node, point)
    }

    override suspend fun uiSwipe(from: GesturePoint, to: GesturePoint, durationMs: Int?): UiGestureResult {
        val duration = durationMs ?: 350
        if (duration !in 50..10000) throw DeviceRpcException(-32602, "duration_ms must be 50..10000")
        pointer(null, from.x, from.y); pointer(null, to.x, to.y)
        return uiGesture(listOf(GestureStroke(listOf(from, to), 0, duration)), null)
    }

    override suspend fun uiScroll(node: String, direction: String, pages: Int?): UiScrollResult {
        val count = pages ?: 1
        if (count !in 1..20) throw DeviceRpcException(-32602, "pages must be 1..20")
        val candidates = when (direction) {
            "down" -> listOf(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            "up" -> listOf(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id, AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
            "left" -> listOf(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id)
            "right" -> listOf(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id)
            else -> throw DeviceRpcException(-32602, "direction must be up/down/left/right")
        }
        var accepted = 0
        repeat(count) {
            pointer(node, null, null)
            val target = cached[node] ?: throw DeviceRpcException(2001, "Node is stale")
            if (!target.isScrollable) throw DeviceRpcException(2002, "Node is not a scroll container")
            val action = candidates.firstOrNull { id -> target.actionList.any { it.id == id } }
                ?: throw DeviceRpcException(2002, "Scroll direction is unsupported")
            AgentRuntime.lastUiEvent = SystemClock.uptimeMillis()
            if (!target.performAction(action)) return UiScrollResult(accepted > 0, count, accepted)
            accepted += 1
            if (it < count - 1) delay(150)
        }
        return UiScrollResult(accepted > 0, count, accepted)
    }

    override suspend fun uiGesture(strokes: List<GestureStroke>, timeoutMs: Int?): UiGestureResult {
        observeWindows().use { /* Validate the complete foreground window family before dispatch. */ }
        if (strokes.size !in 1..10) throw DeviceRpcException(-32602, "Gesture requires 1 to 10 strokes")
        val metrics = screen()
        val builder = GestureDescription.Builder()
        var end = 0L
        for (stroke in strokes) {
            val start = (stroke.start_ms ?: 0).toLong()
            val duration = (stroke.duration_ms ?: 300).toLong()
            if (stroke.points.size !in 1..1000 || start < 0 || duration <= 0 || start + duration > 60000) throw DeviceRpcException(-32602, "Invalid gesture timing or point count")
            if (stroke.points.any { it.x !in 0 until metrics.width || it.y !in 0 until metrics.height }) throw DeviceRpcException(-32602, "Gesture coordinates are outside the screen")
            val path = Path()
            stroke.points.forEachIndexed { index, point -> if (index == 0) path.moveTo(point.x.toFloat(), point.y.toFloat()) else path.lineTo(point.x.toFloat(), point.y.toFloat()) }
            builder.addStroke(GestureDescription.StrokeDescription(path, start, duration))
            end = maxOf(end, start + duration)
        }
        val timeout = timeoutMs?.toLong() ?: (end + 1000)
        if (timeout !in 1..65000) throw DeviceRpcException(-32602, "Invalid gesture timeout")
        return withTimeout(timeout) {
            suspendCancellableCoroutine { continuation ->
                val accepted = service().dispatchGesture(builder.build(), object : AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        AgentRuntime.lastUiEvent = SystemClock.uptimeMillis()
                        if (continuation.isActive) continuation.resume(UiGestureResult(true))
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) { if (continuation.isActive) continuation.resume(UiGestureResult(false)) }
                }, Handler(Looper.getMainLooper()))
                if (!accepted && continuation.isActive) continuation.resumeWithException(DeviceRpcException(2002, "Gesture was rejected"))
            }
        }
    }

    override suspend fun uiWait(until: String, value: String?, timeoutMs: Int?): UiWaitResult {
        if (until !in setOf("idle", "window", "text") || (until != "idle" && value == null)) throw DeviceRpcException(-32602, "Invalid wait condition")
        val timeout = timeoutMs ?: 5000
        if (timeout !in 1..60000) throw DeviceRpcException(-32602, "Invalid wait timeout")
        val deadline = SystemClock.uptimeMillis() + timeout
        do {
            val matched = observeWindows().use { windows ->
                when (until) {
                    "idle" -> SystemClock.uptimeMillis() - AgentRuntime.lastUiEvent >= 300
                    "window" -> windows.packageName == value
                    else -> windows.entries.any { entry -> entry.root.findAccessibilityNodeInfosByText(value).let { nodes ->
                        val found = nodes.isNotEmpty(); nodes.forEach { it.recycle() }; found
                    } }
                }
            }
            if (matched) return UiWaitResult(true)
            delay(50)
        } while (SystemClock.uptimeMillis() < deadline)
        throw DeviceRpcException(2004, "Wait timed out")
    }

    @android.annotation.TargetApi(30)
    private suspend fun captureWindow(windowId: Int?): Bitmap = withTimeout(10000) {
        suspendCancellableCoroutine { continuation ->
            val callback = object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                    try {
                        val hardware = Bitmap.wrapHardwareBuffer(screenshot.hardwareBuffer, screenshot.colorSpace)
                        val copy = try { hardware?.copy(Bitmap.Config.ARGB_8888, false) } finally { hardware?.recycle() }
                        if (copy == null) { if (continuation.isActive) continuation.resumeWithException(DeviceRpcException(-32603, "Cannot copy screenshot")) }
                        else if (continuation.isActive) continuation.resume(copy) else copy.recycle()
                    } catch (_: Exception) {
                        if (continuation.isActive) continuation.resumeWithException(DeviceRpcException(-32603, "Cannot copy screenshot"))
                    } finally { screenshot.hardwareBuffer.close() }
                }
                override fun onFailure(errorCode: Int) {
                    if (continuation.isActive) continuation.resumeWithException(DeviceRpcException(if (errorCode == 6) 2003 else 2002, "Screenshot unavailable ($errorCode)"))
                }
            }
            if (Build.VERSION.SDK_INT >= 34 && windowId != null) service().takeScreenshotOfWindow(windowId, context.mainExecutor, callback)
            else service().takeScreenshot(Display.DEFAULT_DISPLAY, context.mainExecutor, callback)
        }
    }

    override suspend fun uiScreenshot(maxWidth: Int?, windowId: Int?): UiScreenshotInfo {
        if (Build.VERSION.SDK_INT < 30) throw DeviceRpcException(2002, "Screenshots require Android 11 or later")
        if (windowId != null && Build.VERSION.SDK_INT < 34) throw DeviceRpcException(2002, "Window screenshots require Android 14 or later")
        if (maxWidth != null && maxWidth !in 1..4096) throw DeviceRpcException(-32602, "Invalid screenshot max_width")
        val frame = currentCoroutineContext()[RequestFrame] ?: throw DeviceRpcException(-32603, "Screenshot has no request context")
        val observed = observeWindows()
        val signature = observed.signature
        val primary = observed.primary
        val packageName = observed.packageName
        observed.close()
        val selected = if (windowId == null) signature else listOf(signature.firstOrNull { it.id == windowId }
            ?: throw DeviceRpcException(2001, "Window is not part of the foreground application"))
        val bounds = if (windowId != null) selected.single().bounds else signature.first { it.id == primary }.bounds
        fun validateWindows() { observeWindows().use { current ->
            if (current.primary != primary || current.packageName != packageName || windowLayout(current.signature) != windowLayout(signature))
                throw DeviceRpcException(2003, "Window set changed during screenshot")
        } }
        val bitmap: Bitmap = if (Build.VERSION.SDK_INT < 34) captureWindow(null) else {
            val width = bounds.right - bounds.left
            val height = bounds.bottom - bounds.top
            if (width <= 0 || height <= 0 || width.toLong() * height > 20000000) throw DeviceRpcException(2002, "Invalid screenshot bounds")
            val composite = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            try {
                val canvas = Canvas(composite)
                for ((index, window) in selected.sortedBy { it.layer }.withIndex()) {
                    if (index > 0) delay(350)
                    validateWindows()
                    val image = captureWindow(window.id)
                    try {
                        val b = window.bounds
                        canvas.drawBitmap(image, null, Rect(b.left - bounds.left, b.top - bounds.top, b.right - bounds.left, b.bottom - bounds.top), null)
                    } finally { image.recycle() }
                }
                composite
            } catch (error: Exception) { composite.recycle(); throw error }
        }
        try { validateWindows() } catch (error: Exception) { bitmap.recycle(); throw error }
        val output = if (maxWidth != null && bitmap.width > maxWidth) Bitmap.createScaledBitmap(bitmap, maxWidth, maxOf(1, bitmap.height * maxWidth / bitmap.width), true) else bitmap
        try {
            val bytes = ByteArrayOutputStream().also { output.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
            if (bytes.size > 8 * 1024 * 1024) throw DeviceRpcException(2002, "Screenshot exceeds transport limit")
            frame.binary = bytes
            return UiScreenshotInfo("image/png", output.width, output.height, bytes.size,
                if (Build.VERSION.SDK_INT < 34) "display" else if (windowId == null) "application" else "window",
                selected.map { it.id }, if (Build.VERSION.SDK_INT < 34) screen().let { Bounds(0, 0, it.width, it.height) } else bounds)
        } finally { if (output !== bitmap) output.recycle(); bitmap.recycle() }
    }

    override suspend fun notificationList(limit: Int?): NotificationListResult {
        val count = limit ?: 100
        if (count !in 1..1000) throw DeviceRpcException(-32602, "Invalid notification limit")
        return NotificationListResult(notifications().list(count))
    }

    override suspend fun notificationReply(key: String, text: String, actionIndex: Int?): NotificationReplyResult {
        notifications().reply(key, text, actionIndex)
        return NotificationReplyResult(true)
    }

    private companion object {
        val actions = mapOf("click" to AccessibilityNodeInfo.ACTION_CLICK, "long_click" to AccessibilityNodeInfo.ACTION_LONG_CLICK,
            "set_text" to AccessibilityNodeInfo.ACTION_SET_TEXT, "focus" to AccessibilityNodeInfo.ACTION_FOCUS,
            "scroll_forward" to AccessibilityNodeInfo.ACTION_SCROLL_FORWARD, "scroll_backward" to AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD,
            "select" to AccessibilityNodeInfo.ACTION_SELECT)
    }
}
