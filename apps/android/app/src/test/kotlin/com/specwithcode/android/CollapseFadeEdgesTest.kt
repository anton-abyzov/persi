package com.specwithcode.android

import com.specwithcode.android.ui.components.CollapseFadeBands
import com.specwithcode.android.ui.components.collapseFadeEdges
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CollapseFadeEdgesTest {
    private val densities = listOf(1f, 1.5f, 2f, 2.625f, 2.75f, 3f, 3.5f, 4f)

    @Test
    fun everyRowIsCoveredOnceAndNeverFainterThanTheRowAbove() {
        for (density in densities) {
            val height = (420 * density).toInt()
            val edges = collapseFadeEdges(height.toFloat(), 64 * density, 14 * density)
            assertEquals(CollapseFadeBands + 1, edges.size)
            val rows = FloatArray(height)
            val times = IntArray(height)
            for (band in 0 until CollapseFadeBands) {
                for (row in edges[band] until edges[band + 1]) {
                    rows[row] = (band + 0.5f) / CollapseFadeBands
                    times[row]++
                }
            }
            for (row in edges.last() until height) {
                rows[row] = 1f
                times[row]++
            }
            assertTrue("density $density", (edges.first() until height).all { times[it] == 1 })
            assertTrue("density $density", (1 until height).all { rows[it] >= rows[it - 1] })
            assertTrue("density $density", height - edges.last() >= 14 * density)
        }
    }

    @Test
    fun aReplyShorterThanTheFadeStaysInsideItsOwnHeight() {
        for (height in listOf(0f, 1f, 10f, 40f, 100f)) {
            val edges = collapseFadeEdges(height, 168f, 36.75f)
            assertTrue("height $height", edges.all { it >= 0 && it <= height })
            assertTrue("height $height", edges.toList() == edges.sorted())
        }
    }
}
