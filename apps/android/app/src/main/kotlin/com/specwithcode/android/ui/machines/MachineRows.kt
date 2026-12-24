package com.specwithcode.android.ui.machines

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.components.StatusDot
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.components.tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.MachineSummary
import com.specwithcode.wire.MachineColor

/** The desktop's `data-machine-color` hues, the same on every device. */
fun MachineColor.hex(): String = when (this) {
    MachineColor.Violet -> "#7357e6"
    MachineColor.Teal -> "#0e8177"
    MachineColor.Amber -> "#a8650a"
    MachineColor.Rose -> "#cc3a66"
    MachineColor.Blue -> "#2f6fd6"
    MachineColor.Green -> "#2f8040"
    MachineColor.Orange -> "#c2561a"
    MachineColor.Slate -> "#5d6878"
}

/**
 * The small square of a machine's colour that leads its name, as on the desktop's rows. The name
 * is always beside it, so colour never tells machines apart alone, and speech reads the name only.
 */
@Composable
fun MachineSwatch(color: MachineColor?, modifier: Modifier = Modifier) {
    if (color == null) return
    Box(
        modifier
            .size(8.dp)
            .clip(RoundedCornerShape(2.dp))
            .background(Weave.colors.tint(color.hex()))
            .clearAndSetSemantics {},
    )
}

/** The dot's tone for a machine, with a paused connection read as neutral. */
fun MachineSummary.displayTone(): Tone = if (isDisconnected) Tone.Neutral else status.tone()

/**
 * One machine in a grouped list, as in the iPhone's Settings and Machines: its status dot, colour
 * and name, a subtitle and a chevron; tapping opens its page.
 */
@Composable
fun MachineListRow(machine: MachineSummary, subtitle: String, tag: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = WeaveSpacing.s4, end = WeaveSpacing.s3, top = WeaveSpacing.s2, bottom = WeaveSpacing.s2)
            .semantics(mergeDescendants = true) {}
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(28.dp), contentAlignment = Alignment.CenterStart) { StatusDot(machine.displayTone(), size = 10.dp) }
        Column(Modifier.weight(1f).padding(start = WeaveSpacing.s2), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                MachineSwatch(machine.color)
                Text(machine.displayName, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, maxLines = 1)
            }
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, maxLines = 2)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = Weave.colors.muted)
    }
}

/** The last row of a machine list: "Add a device or machine" with Persi, else "Pair a machine". */
@Composable
fun AddMachineRow(title: String, icon: ImageVector, tag: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = WeaveSize.minTap)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = WeaveSpacing.s4, end = WeaveSpacing.s3, top = WeaveSpacing.s2, bottom = WeaveSpacing.s2)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(28.dp), contentAlignment = Alignment.CenterStart) {
            Icon(icon, contentDescription = null, tint = Weave.colors.muted, modifier = Modifier.size(22.dp))
        }
        Text(title, style = MaterialTheme.typography.bodyLarge, color = Weave.colors.ink, modifier = Modifier.weight(1f).padding(start = WeaveSpacing.s2))
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, tint = Weave.colors.muted)
    }
}

/** "Add a device or machine" when Persi can add devices, else "Pair a machine", as on the iPhone. */
fun addMachineTitle(connectConfigured: Boolean): String = if (connectConfigured) "Add a device or machine" else "Pair a machine"
