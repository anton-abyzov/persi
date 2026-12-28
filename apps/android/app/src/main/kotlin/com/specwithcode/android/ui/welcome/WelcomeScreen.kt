package com.specwithcode.android.ui.welcome

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.res.colorResource
import androidx.compose.ui.res.painterResource
import com.specwithcode.android.R
import com.specwithcode.android.app.SignInState
import com.specwithcode.android.ui.components.Banner
import com.specwithcode.android.ui.connect.ConnectSignInButtons
import com.specwithcode.transport.ConnectError
import com.specwithcode.android.ui.components.Tone
import com.specwithcode.android.ui.theme.Weave
import com.specwithcode.android.ui.theme.WeaveRadius
import com.specwithcode.android.ui.theme.WeaveSize
import com.specwithcode.android.ui.theme.WeaveSpacing

/** The iPhone's signed-out welcome line, with "computers" and "phone" for Macs and iPhone. */
/** What the app is for, as the iPhone's pairing welcome says it. */
const val WELCOME_TALK_LINE = "Talk to Persi, follow your projects and answer approvals while you're away from your desk."

const val WELCOME_SIGN_IN_TEXT =
    "Sign in with the same Persi account as on your computer. Your computers appear here, wherever you are. " +
        "Every phone you sign in on gets the same computers."

/** First launch: sign in with Connect, connect with a QR code or link, or look around with sample data. */
@Composable
fun WelcomeScreen(signIn: SignInState, onSignIn: (String) -> Unit, onPair: () -> Unit, onSampleData: () -> Unit) {
    val colors = Weave.colors
    Box(Modifier.fillMaxSize().background(colors.canvas).statusBarsPadding().navigationBarsPadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier
                .widthIn(max = 480.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = WeaveSpacing.s6, vertical = WeaveSpacing.s8)
                .testTag("welcome.screen"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(WeaveSpacing.s4),
        ) {
            // The launcher icon: the Persi tile, top left to bottom right, and the foreground layer whose central
            // 72dp of 108dp holds the mark.
            Box(
                Modifier
                    .size(72.dp)
                    .clip(RoundedCornerShape(20.dp))
                    .background(Brush.linearGradient(listOf(colorResource(R.color.brand_tile_top), colorResource(R.color.brand_tile_center), colorResource(R.color.brand_tile_bottom))))
                    .clearAndSetSemantics {},
                contentAlignment = Alignment.Center,
            ) { Image(painterResource(R.drawable.ic_launcher_foreground), contentDescription = null, modifier = Modifier.requiredSize(108.dp)) }
            // The per/si wordmark, in the colours for the app's own appearance setting.
            Image(
                painterResource(if (colors.isDark) R.drawable.persi_wordmark_dark else R.drawable.persi_wordmark),
                contentDescription = "Persi",
                modifier = Modifier.height(32.dp).semantics { heading() },
            )
            Text("One SI for all your work.", style = MaterialTheme.typography.bodySmall, color = colors.muted)
            Text(
                "SI is short for super intelligence: the models you already use, working as one.",
                style = MaterialTheme.typography.bodySmall,
                color = colors.muted,
                textAlign = TextAlign.Center,
            )
            // The iPhone's welcome line, now that Talk is on this phone too.
            Text(
                WELCOME_TALK_LINE,
                style = MaterialTheme.typography.bodyLarge,
                color = colors.muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.testTag("welcome.talkLine"),
            )
            Spacer(Modifier.heightIn(min = WeaveSpacing.s4))
            Text(
                if (signIn.wasRemoved) ConnectError.DEVICE_REMOVED_MESSAGE else WELCOME_SIGN_IN_TEXT,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.muted,
                textAlign = TextAlign.Center,
                modifier = Modifier.testTag("welcome.signInText"),
            )
            Box(Modifier.testTag("welcome.signIn")) { ConnectSignInButtons(signIn, onSignIn, tagPrefix = "welcome.signIn") }
            signIn.error?.let { Banner(it, Tone.Fail, Modifier.testTag("welcome.error")) }
            signIn.notice?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = colors.muted, textAlign = TextAlign.Center) }
            OutlinedButton(
                onClick = onPair,
                modifier = Modifier.fillMaxWidth().heightIn(min = WeaveSize.minTap).testTag("welcome.pair"),
                shape = RoundedCornerShape(WeaveRadius.lg),
            ) { Text("Connect with a QR code or link") }
            TextButton(
                onClick = onSampleData,
                modifier = Modifier.heightIn(min = WeaveSize.minTap).testTag("welcome.sampleData"),
            ) { Text("Explore with sample data") }
        }
    }
}
