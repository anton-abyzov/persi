package com.specwithcode.android.ui.machines

import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.RowDivider
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSpacing

/** A phone or a computer: what "Add a computer or phone" adds. */
enum class AddDeviceKind(val label: String) { Computer("A computer"), Phone("A phone") }

/** The texts of "Add a computer or phone", the same steps and words as the desktop app's dialog. */
object AddDeviceCopy {
    fun url(kind: AddDeviceKind): String = when (kind) {
        AddDeviceKind.Phone -> "https://specwithcode.com/get"
        AddDeviceKind.Computer -> "https://persi.dev/download"
    }

    /** The link as a person reads it: the store names for a phone, the page's address for a computer. */
    fun shownLink(kind: AddDeviceKind): String = when (kind) {
        AddDeviceKind.Phone -> "App Store or Google Play"
        AddDeviceKind.Computer -> "persi.dev/download"
    }

    fun label(kind: AddDeviceKind): String = if (kind == AddDeviceKind.Phone) "On the new phone" else "On the new computer"

    fun steps(kind: AddDeviceKind, account: String): List<String> = when (kind) {
        AddDeviceKind.Phone -> listOf(
            "Search for Persi in the App Store on an iPhone, or in Google Play on Android.",
            "Sign in as $account.",
            "Your computers show up on the phone by themselves.",
        )
        AddDeviceKind.Computer -> listOf(
            "Open persi.dev/download and install Persi.",
            "Sign in as $account.",
            "In Settings > Machines there, turn on Persi remote access if it is off. It shows up here by itself.",
        )
    }

    fun footer(kind: AddDeviceKind): String = if (kind == AddDeviceKind.Phone) "iPhone or Android." else "Mac, Windows or Linux."

    fun fallbackFooter(signedIn: Boolean): String = if (signedIn) {
        "No account on that computer? Use its QR code or connection link on the same network or over Tailscale."
    } else {
        "Sign in to Persi in Settings to reach every computer on your account, or connect one with its QR code or connection link."
    }
}

/**
 * "Add a computer or phone": one choice, a phone or a computer, and for each the link that gets
 * the app and the account to sign in with. Nothing to do on this phone; the new device shows up
 * by itself. A QR code or link stays as the way in without an account.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddDeviceScreen(signedIn: Boolean, account: String?, onBack: () -> Unit, onPair: () -> Unit) {
    var kind by rememberSaveable { mutableStateOf(AddDeviceKind.Computer) }
    val context = LocalContext.current
    Scaffold(
        containerColor = Weave.colors.canvas,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Weave.colors.canvas),
                navigationIcon = { com.specwithcode.android.ui.home.LeadingWithSidebar { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } } },
                title = { Text("Add a computer or phone") },
            )
        },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(WeaveSpacing.gutter).testTag("addDevice.screen"),
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s6),
        ) {
            SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth()) {
                AddDeviceKind.entries.forEachIndexed { index, option ->
                    SegmentedButton(
                        selected = kind == option,
                        onClick = { kind = option },
                        shape = SegmentedButtonDefaults.itemShape(index, AddDeviceKind.entries.size),
                        modifier = Modifier.testTag("addDevice.kind.${option.name.lowercase()}"),
                    ) { Text(option.label) }
                }
            }
            if (signedIn) {
                Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                    GroupedCard(title = AddDeviceCopy.label(kind)) {
                        AddDeviceCopy.steps(kind, account ?: "your Persi account").forEachIndexed { index, step ->
                            if (index > 0) RowDivider()
                            DetailRow("${index + 1}. $step", tag = "addDevice.step.$index")
                        }
                        RowDivider()
                        DetailRow("Send the link", subtitle = AddDeviceCopy.shownLink(kind), icon = Icons.Filled.Share, tag = "addDevice.share") {
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, AddDeviceCopy.url(kind))
                            context.startActivity(Intent.createChooser(send, null))
                        }
                    }
                    Footer(AddDeviceCopy.footer(kind))
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
                GroupedCard {
                    DetailRow("Connect with a QR code or link", showsChevron = true, tag = "addDevice.pair", onClick = onPair)
                }
                Footer(AddDeviceCopy.fallbackFooter(signedIn))
            }
        }
    }
}

@Composable
private fun Footer(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4))
}
