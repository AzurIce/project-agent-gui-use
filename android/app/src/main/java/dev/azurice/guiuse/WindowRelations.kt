package dev.azurice.guiuse

/** A connected application-window family, never every window of an allowlisted package. */
object WindowRelations {
    data class Entry(val id: Int, val parent: Int?, val packageName: String)

    fun related(primary: Int, packageName: String, entries: List<Entry>): Set<Int> {
        val allowed = entries.filter { it.packageName == packageName }
        val selected = mutableSetOf(primary)
        do {
            val size = selected.size
            for (entry in allowed) {
                if (entry.id in selected && entry.parent != null && allowed.any { it.id == entry.parent }) selected.add(entry.parent)
                if (entry.parent in selected) selected.add(entry.id)
            }
        } while (selected.size != size)
        return selected
    }
}
