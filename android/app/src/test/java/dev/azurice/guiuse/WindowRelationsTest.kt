package dev.azurice.guiuse

import org.junit.Assert.assertEquals
import org.junit.Test

class WindowRelationsTest {
    @Test fun includesNonFocusedPopupAndNestedChildrenButNotOtherAppsOrBackgroundWindows() {
        val entries = listOf(
            WindowRelations.Entry(1, null, "app"),
            WindowRelations.Entry(2, 1, "app"),
            WindowRelations.Entry(3, 2, "app"),
            WindowRelations.Entry(4, 1, "other"),
            WindowRelations.Entry(5, null, "app"),
            WindowRelations.Entry(6, 5, "app"),
        )
        assertEquals(setOf(1, 2, 3), WindowRelations.related(1, "app", entries))
        assertEquals(setOf(1, 2, 3), WindowRelations.related(3, "app", entries))
    }

    @Test fun parentCycleTerminatesAndMissingParentDoesNotIncludeUnrelatedWindows() {
        val entries = listOf(WindowRelations.Entry(1, 2, "app"), WindowRelations.Entry(2, 1, "app"), WindowRelations.Entry(3, 99, "app"))
        assertEquals(setOf(1, 2), WindowRelations.related(1, "app", entries))
        assertEquals(setOf(3), WindowRelations.related(3, "app", entries))
    }
}
