package com.specwithcode.android.ui.connect

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.style.TextAlign
import com.specwithcode.android.app.SignInState
import com.specwithcode.android.app.connect.ConnectSignInMethods
import com.specwithcode.android.ui.components.DetailRow
import com.specwithcode.android.ui.components.SectionLabel
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.transport.ConnectError
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.specwithcode.android.ui.chat.readable
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.components.GroupedCard
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing
import com.specwithcode.sync.AppEngine
import com.specwithcode.sync.ConnectPhone
import kotlinx.coroutines.launch
import kotlin.coroutines.cancellation.CancellationException

/** The words the account card shows, as on the iPhone ("Macs" read "computers"). */
object ConnectAccountText {
    const val DELETE_TITLE = "Delete your account?"
    const val DELETE_MESSAGE =
        "This permanently deletes your Persi account, unlinks your computers from it and signs you out on every device. " +
            "Persi keeps running on your computers, and computers you connected with a QR code or link stay. This can't be undone."
    const val FOOTER = "Your computers signed in to this account appear on this phone."
    const val SIGN_OUT_TITLE = "Sign out?"
    const val SIGN_OUT_MESSAGE = "This phone forgets the computers it reached through your account. Computers you connected with a QR code or link stay."
    const val SIGNED_OUT_CAPTION = "Sign in with the same Persi account as on your computer to reach it from anywhere."

    /** The account row: the name, else the email, else "Signed in"; the email under a name. */
    fun title(displayName: String?, email: String?): String = displayName ?: email ?: "Signed in"

    fun subtitle(displayName: String?, email: String?): String? = if (displayName == null) null else email
}

/**
 * "Account" in Settings while signed in to Persi: who is signed in, Sign out, and Delete account,
 * which Google Play requires for apps with accounts. While it is on screen the app asks the relay
 * again ([onRefresh]), so a session that ended elsewhere turns into Sign in here.
 */
@Composable
fun ConnectAccountCard(
    accountLabel: String?,
    deleting: Boolean,
    onDelete: (onResult: (String?) -> Unit) -> Unit,
    displayName: String? = null,
    onSignOut: (() -> Unit)? = null,
    onRefresh: () -> Unit = {},
) {
    var confirm by remember { mutableStateOf(false) }
    var confirmSignOut by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(accountLabel, displayName) { onRefresh() }
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        GroupedCard(title = "Account", modifier = Modifier.testTag("settings.account")) {
            DetailRow(
                ConnectAccountText.title(displayName, accountLabel),
                subtitle = ConnectAccountText.subtitle(displayName, accountLabel),
                icon = Icons.Filled.AccountCircle,
                tag = "settings.account.user",
            )
            if (onSignOut != null) {
                HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))
                DetailRow("Sign out", icon = Icons.AutoMirrored.Filled.Logout, tag = "settings.signOut") { confirmSignOut = true }
            }
            HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = WeaveSize.minTap)
                    .clickable(enabled = !deleting, role = Role.Button) { confirm = true }
                    .padding(horizontal = WeaveSpacing.s4)
                    .testTag("settings.account.delete"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Filled.Delete, contentDescription = null, tint = Weave.colors.fail, modifier = Modifier.size(22.dp))
                Text(
                    "Delete account",
                    style = MaterialTheme.typography.bodyLarge,
                    color = Weave.colors.fail,
                    modifier = Modifier.weight(1f).padding(start = WeaveSpacing.s3),
                )
                if (deleting) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            }
        }
        Text(
            ConnectAccountText.FOOTER,
            style = MaterialTheme.typography.bodySmall,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4),
        )
        error?.let { Banner(it, Tone.Fail, Modifier.testTag("settings.account.error"), actionLabel = "Dismiss", onAction = { error = null }) }
    }
    if (confirm) {
        AlertDialog(
            onDismissRequest = { confirm = false },
            title = { Text(ConnectAccountText.DELETE_TITLE) },
            text = { Text(ConnectAccountText.DELETE_MESSAGE) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirm = false
                        error = null
                        onDelete { error = it }
                    },
                    modifier = Modifier.testTag("settings.account.delete.confirm"),
                ) { Text("Delete account", color = Weave.colors.fail) }
            },
            dismissButton = { TextButton(onClick = { confirm = false }) { Text("Cancel") } },
        )
    }
    if (confirmSignOut && onSignOut != null) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(ConnectAccountText.SIGN_OUT_TITLE) },
            text = { Text(ConnectAccountText.SIGN_OUT_MESSAGE) },
            confirmButton = {
                TextButton(onClick = { confirmSignOut = false; onSignOut() }, modifier = Modifier.testTag("settings.signOut.confirm")) {
                    Text("Sign out", color = Weave.colors.fail)
                }
            },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text("Cancel") } },
        )
    }
}

/** One button per sign-in method, the first filled; all wait while one runs. */
@Composable
fun ConnectSignInButtons(signIn: SignInState, onSignIn: (String) -> Unit, tagPrefix: String = "connect.signIn") {
    val colors = Weave.colors
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        signIn.methods.ifEmpty { listOf("google") }.forEachIndexed { index, method ->
            val pending = signIn.busy && (signIn.pendingMethod ?: signIn.methods.firstOrNull()) == method
            val content: @Composable () -> Unit = {
                if (pending) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp).padding(end = 4.dp),
                        strokeWidth = 2.dp,
                        color = if (index == 0) colors.onIris else colors.iris,
                    )
                } else {
                    Icon(Icons.Filled.AccountCircle, contentDescription = null, modifier = Modifier.size(18.dp))
                }
                Text(ConnectSignInMethods.title(method), modifier = Modifier.padding(start = WeaveSpacing.s2))
            }
            val modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).testTag("$tagPrefix.$method")
            if (index == 0) {
                Button(onClick = { onSignIn(method) }, enabled = !signIn.busy, modifier = modifier, shape = RoundedCornerShape(WeaveRadius.lg)) { content() }
            } else {
                OutlinedButton(onClick = { onSignIn(method) }, enabled = !signIn.busy, modifier = modifier, shape = RoundedCornerShape(WeaveRadius.lg)) { content() }
            }
        }
    }
}

/**
 * "Account" in Settings while signed out: the sign-in buttons and why to sign in, or that this
 * phone was removed from the account.
 */
@Composable
fun ConnectSignInCard(signIn: SignInState, onSignIn: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().testTag("settings.account"), verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        SectionLabel("Account", Modifier.padding(start = WeaveSpacing.s4))
        ConnectSignInButtons(signIn, onSignIn, tagPrefix = "settings.account.signIn")
        Text(
            if (signIn.wasRemoved) ConnectError.DEVICE_REMOVED_MESSAGE else ConnectAccountText.SIGNED_OUT_CAPTION,
            style = MaterialTheme.typography.bodySmall,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4).testTag("settings.account.caption"),
        )
        signIn.error?.let { Banner(it, Tone.Fail, Modifier.testTag("settings.account.error")) }
        signIn.notice?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted, modifier = Modifier.padding(horizontal = WeaveSpacing.s4)) }
    }
}

/** The steps for an account with no computers yet, as on the iPhone ("Mac" reads "computer"). */
object ConnectNoComputersText {
    val STEPS = listOf(
        "Open Persi on your computer.",
        "Open the account button at the bottom of the sidebar and sign in to Persi. Then turn on Persi remote access in Settings > Machines.",
        "Your computer appears here. Tap it to start.",
    )

    fun signedInAs(displayName: String?, email: String?): String =
        "Signed in as ${displayName ?: email ?: "you"}. No computers on this account yet."
}

/** Signed in, and the account has no computers yet: how to add one, and Check again. */
@Composable
fun ConnectNoComputers(signIn: SignInState, onCheckAgain: () -> Unit, modifier: Modifier = Modifier) {
    val colors = Weave.colors
    Column(
        modifier.fillMaxWidth().padding(vertical = WeaveSpacing.s4).testTag("connect.noComputers"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
    ) {
        Text(
            ConnectNoComputersText.signedInAs(signIn.displayName, signIn.accountLabel),
            style = MaterialTheme.typography.bodyMedium,
            color = colors.muted,
            textAlign = TextAlign.Center,
        )
        GroupedCard {
            ConnectNoComputersText.STEPS.forEachIndexed { index, step ->
                if (index > 0) HorizontalDivider(color = colors.line, modifier = Modifier.padding(start = 60.dp))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s3)
                        .clearAndSetSemantics { contentDescription = "Step ${index + 1}: $step" },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(28.dp).clip(CircleShape).background(colors.irisTint), contentAlignment = Alignment.Center) {
                        Text("${index + 1}", style = MaterialTheme.typography.labelLarge, color = colors.irisStrong)
                    }
                    Text(step, style = MaterialTheme.typography.bodyLarge, color = colors.ink, modifier = Modifier.padding(start = WeaveSpacing.s4))
                }
            }
        }
        OutlinedButton(
            onClick = onCheckAgain,
            enabled = !signIn.refreshing,
            modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("connect.checkAgain"),
            shape = RoundedCornerShape(WeaveRadius.lg),
        ) {
            if (signIn.refreshing) {
                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
            } else {
                Icon(Icons.Filled.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
            }
            Text("Check again", modifier = Modifier.padding(start = WeaveSpacing.s2))
        }
        signIn.notice?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted, textAlign = TextAlign.Center) }
    }
}

/**
 * "Your phones" in Settings: the phones on the signed-in Connect account, each removable. A
 * removed phone signs out and stays out until it signs in again; removing this one signs this
 * phone out, and [onThisPhoneRemoved] lets the app follow.
 */
@Composable
fun ConnectPhonesCard(engine: AppEngine, onThisPhoneRemoved: () -> Unit) {
    val scope = rememberCoroutineScope()
    var phones by remember { mutableStateOf<List<ConnectPhone>?>(null) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }
    var pendingRemoval by remember { mutableStateOf<ConnectPhone?>(null) }
    var removing by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    LaunchedEffect(engine, attempt) {
        loadError = null
        try {
            phones = engine.connectPhones()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (phones == null) loadError = e.readable()
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s2)) {
        GroupedCard(title = "Your phones", modifier = Modifier.testTag("settings.phones")) {
            val list = phones
            when {
                list != null && list.isEmpty() -> PhoneRow("No phones on this account yet", null, null, null, "phone.empty")
                list != null -> list.forEachIndexed { index, phone ->
                    if (index > 0) HorizontalDivider(color = Weave.colors.line, modifier = Modifier.padding(start = WeaveSpacing.s4))
                    PhoneRow(
                        title = phone.title,
                        subtitle = phone.settingsSubtitle(),
                        trailing = if (phone.isThisPhone) "This phone" else null,
                        busy = removing == phone.id,
                        tag = "phone.row.${phone.id}",
                        onClick = if (removing == null) ({ pendingRemoval = phone }) else null,
                    )
                }
                loadError == null -> PhoneRow("Loading phones", null, null, null, "phone.loading", busy = true)
                else -> PhoneRow("Try again", null, null, onClick = { attempt++ }, tag = "phone.retry")
            }
        }
        Text(
            loadError ?: ConnectPhone.REMOVE_FOOTER,
            style = MaterialTheme.typography.bodySmall,
            color = Weave.colors.muted,
            modifier = Modifier.padding(horizontal = WeaveSpacing.s4).testTag("settings.phones.footer"),
        )
        actionError?.let { Banner(it, Tone.Fail, actionLabel = "Dismiss", onAction = { actionError = null }) }
    }
    pendingRemoval?.let { phone ->
        AlertDialog(
            onDismissRequest = { pendingRemoval = null },
            title = { Text(ConnectPhone.confirmTitle(phone)) },
            text = { Text(ConnectPhone.confirmMessage(phone)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRemoval = null
                        removing = phone.id
                        scope.launch {
                            try {
                                engine.connectRemovePhone(phone.id)
                                phones = phones?.filterNot { it.id == phone.id }
                                if (phone.isThisPhone) onThisPhoneRemoved()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                actionError = e.readable()
                            }
                            removing = null
                        }
                    },
                    modifier = Modifier.testTag("phone.remove.confirm"),
                ) { Text(if (phone.isThisPhone) "Remove and sign out" else "Remove", color = Weave.colors.fail) }
            },
            dismissButton = { TextButton(onClick = { pendingRemoval = null }) { Text("Cancel") } },
        )
    }
}

@Composable
private fun PhoneRow(
    title: String,
    subtitle: String?,
    trailing: String?,
    onClick: (() -> Unit)?,
    tag: String,
    busy: Boolean = false,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .padding(horizontal = WeaveSpacing.s4, vertical = WeaveSpacing.s2)
            .semantics(mergeDescendants = true) {}
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            subtitle?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted) }
        }
        when {
            busy -> CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            trailing != null -> Text(trailing, style = MaterialTheme.typography.bodySmall, color = Weave.colors.muted)
        }
    }
}
