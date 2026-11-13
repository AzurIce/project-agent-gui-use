package dev.azurice.guiuse

import dev.azurice.guiuse.protocol.*

/** Pure geometry/timing rules shared by physical actions and their regression tests. */
object UiGeometry {
    fun intersect(a: Bounds, b: Bounds): Bounds? {
        val left = maxOf(a.left, b.left)
        val top = maxOf(a.top, b.top)
        val right = minOf(a.right, b.right)
        val bottom = minOf(a.bottom, b.bottom)
        return if (left < right && top < bottom) Bounds(left, top, right, bottom) else null
    }

    fun center(bounds: Bounds): GesturePoint? =
        if (bounds.left < bounds.right && bounds.top < bounds.bottom)
            GesturePoint(bounds.left + (bounds.right - bounds.left) / 2, bounds.top + (bounds.bottom - bounds.top) / 2)
        else null

    fun contains(bounds: Bounds, point: GesturePoint) =
        point.x >= bounds.left && point.x < bounds.right && point.y >= bounds.top && point.y < bounds.bottom

    fun doubleTap(point: GesturePoint, intervalMs: Int = 120): List<GestureStroke> {
        if (intervalMs !in 70..300) throw DeviceRpcException(-32602, "interval_ms must be 70..300; it is the interval between touch-downs")
        return listOf(
            GestureStroke(points = listOf(point), start_ms = 0, duration_ms = 50),
            GestureStroke(points = listOf(point), start_ms = intervalMs, duration_ms = 50),
        )
    }
}
