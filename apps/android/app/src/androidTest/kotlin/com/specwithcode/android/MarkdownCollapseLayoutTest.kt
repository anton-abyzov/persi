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
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class MarkdownCollapseLayoutTest {
    @get:Rule val compose = createComposeRule()

    /** Pixels beside "Show more" that are not the surface, and those in the text above it. */
    private fun inkBesideAndAbove(): Pair<Int, Int> {
        val root = compose.onNodeWithTag("root").fetchSemanticsNode().boundsInRoot
        val more = compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().boundsInRoot
        val pixels = compose.onNodeWithTag("root").captureToImage().toPixelMap()
        val split = (more.top - root.top).toInt()
        val left = (more.right - root.left).toInt() + 2
        fun ink(rows: IntRange) = rows.sumOf { y -> (left until pixels.width).count { x -> pixels[x, y] != Color.White } }
        return ink(split + 1 until (more.bottom - root.top).toInt()) to ink(0 until split)
    }

    @Test fun aCollapsedReplyNeverDrawsUnderShowMore() {
        val reply = List(12) { "Paragraph $it keeps going so that it wraps across several lines of a narrow phone column." }.joinToString("\n\n")
        compose.setContent {
            WeaveTheme {
                Column(Modifier.testTag("root").width(320.dp).background(Color.White)) {
                    MarkdownText(reply, collapsible = true, collapsedHeight = 160.dp, surface = Color.White)
                }
            }
        }
        compose.waitForIdle()

        val (beside, above) = inkBesideAndAbove()
        assertTrue("the opening of the reply must still show", above > 0)
        assertEquals("the reply is drawn under Show more", 0, beside)

        // Opening it lays the whole reply out above the button, unclipped.
        val collapsedTop = compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().positionInRoot.y
        compose.onNodeWithTag("markdown.showMore").performClick()
        compose.waitForIdle()
        assertTrue(compose.onNodeWithTag("markdown.showMore").fetchSemanticsNode().positionInRoot.y > collapsedTop)
    }
}
