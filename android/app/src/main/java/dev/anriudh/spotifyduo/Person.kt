package dev.anriudh.spotifyduo

/**
 * Per-person visual identity, by position in the Worker's list. That list is
 * ordered by id, so each person has the same colour on both phones.
 */
object Person {
    fun chipFor(slot: Int): Int = if (slot == 0) R.drawable.chip_blue else R.drawable.chip_pink

    fun barFor(slot: Int): Int = if (slot == 0) R.id.progress_blue else R.id.progress_pink

    fun otherBar(bar: Int): Int = if (bar == R.id.progress_blue) R.id.progress_pink else R.id.progress_blue
}
