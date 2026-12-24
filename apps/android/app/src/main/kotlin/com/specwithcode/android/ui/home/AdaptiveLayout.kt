package com.specwithcode.android.ui.home

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.plus
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.VerticalDivider
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.ui.Alignment
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.theme.Weave

/**
 * How much room a screen has, from the width it is given rather than the device: a foldable or a
 * split-screen window can be any width. Port of the iPhone's `WeaveLayoutClass`, with its
 * breakpoints in dp. [Wide] starts at [SIDEBAR_BREAKPOINT], where navigation sits beside the detail.
 */
enum class WeaveLayoutClass {
    /** Under 375 dp: small phones, narrow split screen. */
    Compact,

    /** 375 to 429 dp: most phones held upright. */
    Regular,

    /** 430 to 759 dp: large phones, a phone in landscape, a book-style foldable unfolded upright. */
    Large,

    /** From 760 dp: tablets, unfolded foldables in landscape, wide windows. */
    Wide,
    ;

    companion object {
        val SIDEBAR_BREAKPOINT: Dp = 760.dp

        /** Width of the persistent sidebar. */
        val SIDEBAR_WIDTH: Dp = 320.dp

        fun of(width: Dp): WeaveLayoutClass = when {
            width < 375.dp -> Compact
            width < 430.dp -> Regular
            width < SIDEBAR_BREAKPOINT -> Large
            else -> Wide
        }
    }
}

/** True inside the detail pane while the sidebar is beside it: screens drop their own drawer and menu button. */
val LocalSidebarVisible = staticCompositionLocalOf { false }

/**
 * The app's frame. From [WeaveLayoutClass.Wide] the [sidebar] is a column beside [content] (when
 * [showsSidebar]); below it, [content] takes the whole width and screens offer the sidebar as a
 * drawer. [content] stays at one place in the tree, so crossing the breakpoint (a fold, an unfold,
 * a rotation) keeps its state.
 */
@Composable
fun AdaptiveLayout(
    showsSidebar: Boolean,
    sidebar: @Composable () -> Unit,
    /** Shown above [content] under the status bar, e.g. "Allow this phone"; null shows nothing. */
    banner: (@Composable () -> Unit)? = null,
    /** Toasts over every screen, e.g. "Persi is back on Studio". */
    toast: SnackbarHostState? = null,
    /** On a wide screen, the column takes the whole width ("Coordinator only"); [content] stays composed. */
    columnOnly: Boolean = false,
    /** The person hid the column ("Hide sidebar"): a wide screen shows [content] alone. */
    collapsed: Boolean = false,
    /** Brings the hidden column back; offered to [content] through [LocalShowSidebar]. */
    onShowSidebar: (() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val wide = showsSidebar && WeaveLayoutClass.of(maxWidth) == WeaveLayoutClass.Wide
        val visible = wide && !collapsed
        val showSidebar = if (wide && collapsed) onShowSidebar else null
        val wholeWidth = visible && columnOnly
        Row(Modifier.fillMaxSize()) {
            if (visible) {
                Box(
                    (if (wholeWidth) Modifier.weight(1f) else Modifier.width(WeaveLayoutClass.SIDEBAR_WIDTH)).fillMaxHeight()
                        .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Vertical + WindowInsetsSides.Start))
                        .testTag("sidebar"),
                ) { sidebar() }
                if (!wholeWidth) VerticalDivider(color = Weave.colors.line)
            }
            Column(if (wholeWidth) Modifier.width(0.dp).fillMaxHeight() else Modifier.weight(1f).fillMaxHeight()) {
                if (banner != null) {
                    Box(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))) { banner() }
                }
                // Under a banner the status bar is already cleared: screens below skip it.
                val below = if (banner != null) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier
                Box(Modifier.weight(1f).fillMaxWidth().then(below)) {
                    CompositionLocalProvider(LocalSidebarVisible provides visible, LocalShowSidebar provides showSidebar) { content() }
                    toast?.let { SnackbarHost(it, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().imePadding()) }
                }
            }
        }
    }
}
