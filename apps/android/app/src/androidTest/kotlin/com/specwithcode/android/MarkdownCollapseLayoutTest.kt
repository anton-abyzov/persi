package com.specwithcode.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PixelMap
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

    private fun PixelMap.ink(rows: IntRange, from: Int = 0) =
        rows.sumOf { y -> (from until width).count { x -> this[x, y] != Color.White } }

    @Test fun aCollapsedReplyNeverDrawsUnderShowMore() {
        // One paragraph below the collapse budget keeps the same line breaks in both states.
        val reply = "Long replies keep wrapping across the page as you type. ".repeat(14)
        compose.setContent {
            WeaveTheme(appearance = AppearancePreference.Light) {
                Column(Modifier.testTag("root").width(320.dp).background(Color.White)) {
                    MarkdownText(reply, collapsible = true, collapsedHeight = 160.dp, surface = Color.White)
                }
            }
        }
        compose.waitForIdle()

        val rootNode = compose.onNodeWithTag("root")
        val button = compose.onNodeWithTag("markdown.showMore")
        val root = rootNode.fetchSemanticsNode().boundsInRoot
        val more = button.fetchSemanticsNode().boundsInRoot
        val collapsed = rootNode.captureToImage().toPixelMap()
        val split = (more.top - root.top).toInt()
        val left = (more.right - root.left).toInt() + 2
        val bottom = (more.bottom - root.top).toInt().coerceAtMost(collapsed.height)
        val clear = with(compose.density) { 10.dp.roundToPx() }
        val fadeRows = (split - clear).coerceAtLeast(0) until split - 1
        assertTrue("the opening of the reply must still show", collapsed.ink(0 until split, left) > 0)
        assertEquals("the reply is drawn under Show more", 0, collapsed.ink(split + 1 until bottom, left))
        assertEquals("the reply must fade out before Show more", 0, collapsed.ink(fadeRows))

        // Check the original rows again to rule out a blank gap in the text.
        button.performClick()
        compose.waitForIdle()
        assertTrue(button.fetchSemanticsNode().positionInRoot.y > more.top)
        val expanded = rootNode.captureToImage().toPixelMap()
        assertTrue("the expanded reply must show text in the same rows", expanded.ink(fadeRows) > 0)
    }
}
