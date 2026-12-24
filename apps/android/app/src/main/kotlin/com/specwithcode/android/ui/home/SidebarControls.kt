package com.specwithcode.android.ui.home

import androidx.compose.foundation.layout.Row
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.MenuOpen
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag

/**
 * Set inside the screen beside the column while the layout is wide and the person hid the column
 * ([RootRouter.sidebarCollapsed]): what brings it back. Null on a phone and while the column shows.
 */
val LocalShowSidebar = compositionLocalOf<(() -> Unit)?> { null }

/**
 * "Show sidebar" in a screen's chrome, as the iPhone's `MenuButton` on a wide screen with the
 * column hidden. Draws nothing anywhere else.
 */
@Composable
fun ShowSidebarButton() {
    val show = LocalShowSidebar.current ?: return
    IconButton(onClick = show, modifier = Modifier.testTag("chrome.show-sidebar")) {
        Icon(Icons.Filled.Menu, contentDescription = "Show sidebar")
    }
}

/** A screen's leading control ([leading], usually Back) followed by [ShowSidebarButton]. */
@Composable
fun LeadingWithSidebar(leading: @Composable () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        leading()
        ShowSidebarButton()
    }
}

/** "Hide sidebar" at the top of the wide column, as the iPhone's `ColumnHeader`. */
@Composable
fun HideSidebarButton(onHide: () -> Unit) {
    IconButton(onClick = onHide, modifier = Modifier.testTag("sidebar.collapse")) {
        Icon(Icons.AutoMirrored.Filled.MenuOpen, contentDescription = "Hide sidebar")
    }
}
