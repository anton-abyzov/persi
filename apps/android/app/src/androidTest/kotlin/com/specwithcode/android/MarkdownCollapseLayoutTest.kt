package com.specwithcode.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.specwithcode.android.ui.components.MarkdownText
import com.specwithcode.android.ui.theme.WeaveTheme
import com.specwithcode.sync.AppearancePreference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MarkdownCollapseLayoutTest {
    @get:Rule val compose = createComposeRule()

    /** Pixels that are not the surface: beside "Show more", in the text above it, and in the clear band the fade ends in. */
    private fun ink(): Triple<Int, Int, Int> {
        val root = compose.onNodeWithTag("root").fetchSemanticsNode().boundsInRoot
        val more = compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().boundsInRoot
        val pixels = compose.onNodeWithTag("root").captureToImage().toPixelMap()
        val split = (more.top - root.top).toInt()
        val left = (more.right - root.left).toInt() + 2
        fun count(rows: IntRange, from: Int) = rows.sumOf { y -> (from until pixels.width).count { x -> pixels[x, y] != Color.White } }
        val bottom = (more.bottom - root.top).toInt().coerceAtMost(pixels.height)
        val clear = with(compose.density) { 10.dp.roundToPx() }
        return Triple(count(split + 1 until bottom, left), count(0 until split, left), count(split - clear until split - 1, 0))
    }

    @Test fun aCollapsedReplyNeverDrawsUnderShowMore() {
        val reply = List(12) { "Paragraph $it keeps going so that it wraps across several lines of a narrow phone column." }.joinToString("\n\n")
        compose.setContent {
            WeaveTheme(appearance = AppearancePreference.Light) {
                Column(Modifier.testTag("root").width(320.dp).background(Color.White)) {
                    MarkdownText(reply, collapsible = true, collapsedHeight = 160.dp, surface = Color.White)
                }
            }
        }
        compose.waitForIdle()

        val (beside, above, clear) = ink()
        assertTrue("the opening of the reply must still show", above > 0)
        assertEquals("the reply is drawn under Show more", 0, beside)
        assertEquals("the reply must fade out before Show more", 0, clear)

        // Opening it lays the whole reply out above the button, unclipped.
        val collapsedTop = compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().positionInRoot.y
        compose.onNodeWithTag("markdown.showMore").performClick()
        compose.waitForIdle()
        assertTrue(compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().positionInRoot.y > collapsedTop)
    }
}
