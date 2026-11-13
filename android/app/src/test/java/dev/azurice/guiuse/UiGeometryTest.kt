package dev.azurice.guiuse

import dev.azurice.guiuse.protocol.*
import org.junit.Assert.*
import org.junit.Test

class UiGeometryTest {
    @Test fun doubleTapHasTwoSeparateContactsAndAnActualGap() {
        val point = GesturePoint(101, 336)
        val strokes = UiGeometry.doubleTap(point)
        assertEquals(2, strokes.size)
        assertEquals(0, strokes[0].start_ms)
        assertEquals(50, strokes[0].duration_ms)
        assertEquals(120, strokes[1].start_ms)
        assertTrue(strokes[1].start_ms!! > strokes[0].start_ms!! + strokes[0].duration_ms!!)
        assertEquals(listOf(point), strokes[0].points)
        assertEquals(listOf(point), strokes[1].points)
    }
    @Test fun doubleTapRejectsOverlappingOrExcessiveIntervals() {
        for (interval in listOf(-1, 0, 50, 69, 301)) {
            try { UiGeometry.doubleTap(GesturePoint(0, 0), interval); fail("accepted $interval") }
            catch (error: DeviceRpcException) { assertEquals(-32602, error.code) }
        }
    }
    @Test fun offscreenInvertedAndZeroBoundsHaveNoCenter() {
        val screen = Bounds(0, 0, 1080, 2354)
        for (bounds in listOf(Bounds(467, 2425, 611, 2354), Bounds(0, 300, 1080, 300), Bounds(-50, -30, -1, -1))) {
            assertNull(UiGeometry.intersect(bounds, screen))
        }
        assertNull(UiGeometry.center(Bounds(0, 20, 10, 10)))
    }
    @Test fun partialVisibilityIsClippedAndCenterIsAnIntegerInsideIt() {
        val bounds = UiGeometry.intersect(Bounds(-50, 100, 151, 300), Bounds(0, 0, 1080, 200))!!
        assertEquals(Bounds(0, 100, 151, 200), bounds)
        val point = UiGeometry.center(bounds)!!
        assertEquals(GesturePoint(75, 150), point)
        assertTrue(UiGeometry.contains(bounds, point))
        assertFalse(UiGeometry.contains(bounds, GesturePoint(151, 150)))
    }
}
