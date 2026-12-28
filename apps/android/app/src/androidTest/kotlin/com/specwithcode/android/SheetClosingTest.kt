package com.specwithcode.android

import android.app.Activity
import android.app.Application
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inspector.WindowInspector
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.AndroidUiDispatcher
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import com.specwithcode.android.ui.chat.MemoParts
import com.specwithcode.android.ui.chat.ModelPickerSheet
import com.specwithcode.android.ui.chat.RecordedMemoSheet
import com.specwithcode.android.ui.settings.ReplyVoiceEditorSheet
import com.specwithcode.android.ui.theme.WeaveTheme
import com.specwithcode.sync.AppearancePreference
import com.specwithcode.sync.RecordedMemoFlow
import com.specwithcode.sync.ReplyVoiceEditor
import com.specwithcode.wire.ReplyVoiceSettings
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.GlobalScope
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The sheets with a text field tell the screen that they closed: once, and only when they did.
 *
 * Runs on the phone's own frames, without a Compose test clock: whether a sheet notices that it
 * closed depends on the order of animation, layout and coroutines within one frame. Uses only the
 * sheets' own parameters, so it also builds against older versions of them.
 */
@RunWith(AndroidJUnit4::class)
// Before Android 11 a test cannot give a window a keyboard; before 12 a spare Back ends the activity.
@SdkSuppress(minSdkVersion = Build.VERSION_CODES.S)
class SheetClosingTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    /** While they open, the picker is tried on [every] frame; the others share its code, so every second one. */
    private enum class Kind(val title: String, val every: Int) { Picker("Done", 1), Memo("Cancel", 2), ReplyVoice("Done", 2) }

    /** The screen that owns the sheet. */
    private var open by mutableStateOf(false)
    private var round by mutableIntStateOf(0)
    @Volatile private var closings = 0
    @Volatile private var onClosed: () -> Unit = { open = false }
    /** The frames this phone takes to close the sheet, measured before each test. */
    private var closingFrames = 0
    /** Android built the activity again with the sheet open, so the test touched one that is gone. */
    @Volatile private var rebuiltWhileOpen = false
    private lateinit var memo: RecordedMemoFlow
    private lateinit var scenario: ActivityScenario<ComponentActivity>

    // Closing

    @Test fun thePickerClosesWheneverTheKeyboardMoves() = closesWheneverTheKeyboardMoves(Kind.Picker)

    @Test fun theMemoClosesWheneverTheKeyboardMoves() = closesWheneverTheKeyboardMoves(Kind.Memo)

    @Test fun theReplyVoiceClosesWheneverTheKeyboardMoves() = closesWheneverTheKeyboardMoves(Kind.ReplyVoice)

    @Test fun withAnimationsOffThePickerClosesWheneverTheKeyboardMoves() {
        closesWheneverTheKeyboardMoves(Kind.Picker, animated = false)
    }

    /** The keyboard may come or go on any frame of the closing animation, the last one included. */
    private fun closesWheneverTheKeyboardMoves(kind: Kind, animated: Boolean = true) = inActivity(kind, animated) {
        val wrong = mutableListOf<String>()
        for (comes in listOf(true, false)) for (frame in lastFrames(all = kind == Kind.Picker)) {
            val window = openSheet()
            if (!comes) {
                onMain { keyboard(window, KEYBOARD) }
                SystemClock.sleep(SETTLING_MILLIS)
            }
            onMain {
                tapAbove(window)
                afterFrames(frame) { keyboard(window, if (comes) KEYBOARD else 0) }
            }
            waitFor(CLOSING_MILLIS) { !open }
            SystemClock.sleep(LATE_MILLIS)
            if (closings != 1) wrong += "keyboard ${if (comes) "comes" else "goes"} on frame $frame: told $closings times"
            leave()
        }
        assertEquals("closings", emptyList<String>(), wrong)
    }

    @Test fun aTapAboveClosesOnce() = everySheet { closesOnce("tap") { onMain { tapAbove(it) } } }

    @Test fun aSwipeDownClosesOnce() = everySheet { closesOnce("swipe") { drag(it, from = handle(), by = 900, steps = 8) } }

    @Test fun backClosesOnce() = everySheet { closesOnce("Back") { back() } }

    @Test fun backTwiceClosesOnce() = everySheet {
        closesOnce("Back twice") {
            back()
            back()
        }
    }

    @Test fun aTapThenBackClosesOnce() = everySheet {
        closesOnce("tap, then Back") {
            onMain { tapAbove(it) }
            back()
        }
    }

    @Test fun theButtonClosesOnce() = everySheet {
        closesOnce("button") {
            val at = onScreen(title)!!
            onMain { tap(it, at.exactCenterX(), at.exactCenterY()) }
        }
    }

    /** Closing it before the opening animation ended. */
    @Test fun aSheetTappedAwayWhileItOpensClosesOnce() = everySheet {
        val wrong = mutableListOf<String>()
        for (frame in 2..OPENING_FRAMES step every) {
            val window = openSheet(settle = false)
            onMain { afterFrames(frame) { tapAbove(window) } }
            waitFor(CLOSING_MILLIS) { !open }
            SystemClock.sleep(LATE_MILLIS)
            if (closings != 1) wrong += "tapped on frame $frame: told $closings times"
            leave()
        }
        assertEquals("$name closings", emptyList<String>(), wrong)
    }

    /** The test's own screen outlives Android building the activity again. */
    @Test fun aRebuiltActivityShowsTheSheet() = inActivity(Kind.Picker) {
        scenario.recreate()
        closesOnce("tap in a rebuilt activity") { onMain { tapAbove(it) } }
    }

    /** A rebuilt activity opens a new sheet, which nobody touched, so what the test saw means nothing. */
    @Test fun aTestWhoseSheetWasRebuiltRunsAgain() {
        for (fails in listOf(true, false)) {
            var tries = 0
            inActivity(Kind.Picker) {
                openSheet()
                if (++tries == 1) {
                    scenario.recreate()
                    if (fails) error("not a finding")
                }
                leave()
            }
            assertEquals("tries when the first ${if (fails) "fails" else "passes"}", 2, tries)
        }
    }

    // Staying open

    /** The keyboard may come or go on any frame of the opening animation, the last one included. */
    @Test fun openingThePickerNeverCloses() = openingNeverCloses(Kind.Picker)

    @Test fun openingTheMemoNeverCloses() = openingNeverCloses(Kind.Memo)

    @Test fun openingTheReplyVoiceNeverCloses() = openingNeverCloses(Kind.ReplyVoice)

    private fun openingNeverCloses(kind: Kind) = inActivity(kind) {
        val wrong = mutableListOf<String>()
        for (comes in listOf(true, false)) for (frame in 0..OPENING_FRAMES step every) {
            val window = openSheet(settle = false)
            onMain {
                if (!comes) keyboard(window, KEYBOARD)
                afterFrames(frame) { keyboard(window, if (comes) KEYBOARD else 0) }
            }
            SystemClock.sleep(OPENING_MILLIS + LATE_MILLIS)
            if (closings != 0 || onScreen(title) == null) wrong += "keyboard ${if (comes) "comes" else "goes"} on frame $frame: told $closings times, on screen ${onScreen(title) != null}"
            leave()
        }
        assertEquals("$name after opening", emptyList<String>(), wrong)
    }

    /** A finger that rests past the point of closing has not let go yet. */
    @Test fun aHeldDragNeverCloses() = everySheet {
        for ((place, from) in listOf<Pair<String, () -> Pair<Float, Float>>>("handle" to { handle() }, "content" to { content() })) {
            val window = openSheet()
            drag(window, from(), by = 400, steps = 12, holdMillis = 800, back = true)
            SystemClock.sleep(LATE_MILLIS)
            assertEquals("$name closings after a drag by the $place and back", 0, closings)
            check(onScreen(title) != null) { "$name left the screen after a drag by the $place and back" }
            leave()
        }
    }

    /** Dragging the content puts the keyboard away, which moves the sheet under the finger. */
    @Test fun aHeldDragNeverClosesAsTheKeyboardGoes() = everySheet {
        val window = openSheet()
        onMain { keyboard(window, KEYBOARD) }
        SystemClock.sleep(SETTLING_MILLIS)
        var whileHeld = -1
        drag(window, content(), by = 400, steps = 6, holdMillis = 800, back = true, held = { keyboard(window, 0) }, beforeBack = { whileHeld = closings })
        SystemClock.sleep(LATE_MILLIS)
        assertEquals("$name closings with the finger down", 0, whileHeld)
        // Where it rests after the finger lifts is up to Material; the screen must know it.
        assertEquals("$name closings, on screen ${onScreen(title) != null}", if (onScreen(title) != null) 0 else 1, closings)
        leave()
    }

    /**
     * A finger that catches the sheet as it closes and pulls it all the way up keeps it, however
     * long it rests first. The memo and the reply voice scroll under a finger on their content, so
     * Material mostly goes on closing them; the screen must be told right either way.
     */
    @Test fun aClosingSheetCaughtByAFingerStays() = everySheet {
        // Pulled part of the way, Material chooses; all the way up, nothing is left to animate as the finger lifts.
        for (place in listOf("handle", "content")) for (pull in listOf(-300, -1_500)) {
            var kept = 0
            // The sheet moves away under the finger, so a try can miss it.
            repeat(CATCHES) {
                val window = openSheet()
                val from = if (place == "handle") handle() else content()
                onMain { tapAbove(window) }
                drag(window, from, by = pull, steps = 6, holdMillis = 600)
                SystemClock.sleep(CLOSING_MILLIS)
                val there = onScreen(title) != null
                Log.i("SheetClosingTest", "caught: $name $place $pull there $there open $open told $closings")
                assertEquals("$name held open, $place by $pull", there, open)
                assertEquals("$name closings, $place by $pull", if (there) 0 else 1, closings)
                if (there) kept++
                leave()
            }
            if (pull < -1_000 && (place == "handle" || this == Kind.Picker)) check(kept > 0) { "$name was never kept by the $place" }
        }
    }

    @Test fun aSheetOpenedAgainAtOnceStays() = everySheet {
        val window = openSheet()
        onClosed = {
            open = false
            // The next frame, as a quick second tap on the button that opens it.
            afterFrames(1) { round++; open = true }
        }
        onMain { tapAbove(window) }
        waitFor(CLOSING_MILLIS) { closings == 1 }
        onClosed = { open = false }
        SystemClock.sleep(OPENING_MILLIS + LATE_MILLIS)
        assertEquals("$name closings", 1, closings)
        check(open && onScreen(title) != null) { "$name did not stay open" }
        onMain { closings = 0; tapAbove(sheetWindow()) }
        waitFor(CLOSING_MILLIS) { !open }
        SystemClock.sleep(LATE_MILLIS)
        assertEquals("$name closings the second time", 1, closings)
        leave()
    }

    /** Opened again before the screen drew without it, so it is the same sheet, and it closes again. */
    @Test fun aSheetOpenedAgainInTheSameFrameComesBack() = everySheet {
        for (settled in listOf(true, false)) {
            val closing = "$name, closed again ${if (settled) "once open" else "on its way back"}"
            val window = openSheet()
            val openTop = checkNotNull(onScreen(title)) { "$closing: not on the screen" }.top
            onClosed = { open = false; open = true }
            onMain { tapAbove(window) }
            waitFor(CLOSING_MILLIS) { closings == 1 }
            onClosed = { open = false }
            SystemClock.sleep(if (settled) OPENING_MILLIS + LATE_MILLIS else RETURNING_MILLIS)
            val back = checkNotNull(onScreen(title)) { "$closing: did not come back" }
            // A slow phone may show it only once it is open; then this try was a settled one too.
            if (!settled && back.top <= openTop) Log.w("SheetClosingTest", "$closing: already open")
            assertEquals("$closing: closings", 1, closings)
            onMain { tapAbove(window) }
            waitFor(CLOSING_MILLIS) { !open }
            SystemClock.sleep(LATE_MILLIS)
            assertEquals("$closing: closings the second time", 2, closings)
            leave()
        }
    }

    /** Words to review that arrive while the memo slides away keep it, and it is on the screen. */
    @Test fun aMemoWithWordsStays() = inActivity(Kind.Memo) {
        val wrong = mutableListOf<String>()
        var keptWhileClosing = 0
        for (frame in lastFrames(all = true)) {
            val window = openSheet()
            onMain {
                memo.select(ByteArray(2_000), "audio/mp4")
                tapAbove(window)
                afterFrames(frame) { if (open) review() }
            }
            SystemClock.sleep(CLOSING_MILLIS + OPENING_MILLIS)
            // Closed before the words came is right too; held but off the screen is not.
            if (open && (closings != 0 || onScreen(title) == null)) wrong += "words on frame $frame: told $closings times, on screen ${onScreen(title) != null}"
            if (open && frame > 0) keptWhileClosing++
            if (!open && closings != 1) wrong += "words on frame $frame: told $closings times"
            leave()
        }
        assertEquals("memos", emptyList<String>(), wrong)
        check(keptWhileClosing > 0) { "no memo was kept, so none was tested" }
    }

    @Test fun aMemoWithWordsRefusesATapAndBack() = inActivity(Kind.Memo) {
        val window = openSheet()
        onMain { memo.select(ByteArray(2_000), "audio/mp4"); review() }
        SystemClock.sleep(SETTLING_MILLIS)
        onMain { tapAbove(window) }
        SystemClock.sleep(CLOSING_MILLIS)
        back()
        SystemClock.sleep(CLOSING_MILLIS)
        assertEquals("closings", 0, closings)
        val cancel = checkNotNull(onScreen(title)) { "the memo left the screen" }
        onMain { tap(window, cancel.exactCenterX(), cancel.exactCenterY()) }
        waitFor(CLOSING_MILLIS) { !open }
        SystemClock.sleep(LATE_MILLIS)
        assertEquals("closings by Cancel", 1, closings)
        leave()
    }

    // The screen

    private fun everySheet(test: Kind.() -> Unit) = Kind.entries.forEach { inActivity(it, test = test) }

    /**
     * Test phones run with animations off, which leaves one frame of each to test, and Compose
     * may miss a change of that setting. So the screen gets an animation speed of its own.
     */
    private fun inActivity(kind: Kind, animated: Boolean = true, test: Kind.() -> Unit) {
        repeat(TRIES) {
            rebuiltWhileOpen = false
            val result = runCatching { tryInActivity(kind, animated, test) }
            if (!rebuiltWhileOpen) return result.getOrThrow()
            Log.w("SheetClosingTest", "Android rebuilt the activity under an open sheet: again", result.exceptionOrNull())
        }
        error("Android rebuilt the activity under an open sheet $TRIES times")
    }

    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private fun tryInActivity(kind: Kind, animated: Boolean, test: Kind.() -> Unit) {
        val speed = object : MotionDurationScale {
            override val scaleFactor = if (animated) 1f else 0f
        }
        val recomposer = Recomposer(AndroidUiDispatcher.Main + speed)
        GlobalScope.launch(AndroidUiDispatcher.Main) { recomposer.runRecomposeAndApplyChanges() }
        // Android may build the activity again, as it does soon after a phone starts, so each one gets the screen.
        val screen = object : Application.ActivityLifecycleCallbacks {
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityResumed(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
            override fun onActivityCreated(activity: Activity, state: Bundle?) {
                if (activity.javaClass != ComponentActivity::class.java) return
                if (open) rebuiltWhileOpen = true
                (activity as ComponentActivity).setContent(recomposer) {
                    WeaveTheme(appearance = AppearancePreference.Light) { if (open) key(round) { Sheet(kind) } }
                }
            }
        }
        val app = instrumentation.targetContext.applicationContext as Application
        app.registerActivityLifecycleCallbacks(screen)
        try {
            ActivityScenario.launch(ComponentActivity::class.java).use { launched ->
                scenario = launched
                try {
                    closingFrames = measureClosing()
                    Log.i("SheetClosingTest", "animated $animated, the sheet closes in $closingFrames frames")
                    kind.test()
                } finally {
                    leave()
                }
            }
        } finally {
            app.unregisterActivityLifecycleCallbacks(screen)
            onMain { recomposer.cancel() }
        }
    }

    @Composable
    private fun Sheet(kind: Kind) {
        val dismiss = { closings++; onClosed() }
        when (kind) {
            Kind.Picker -> ModelPickerSheet(models = emptyList(), selectedId = null, recentIds = emptyList(), onPick = {}, onDismiss = dismiss)
            Kind.Memo -> RecordedMemoSheet(
                remember { RecordedMemoFlow({ _, _, _ -> error("offline") }, { _, _ -> "Words to review" }, {}).also { memo = it } },
                MemoParts(),
                onAddToDraft = {},
                onDismiss = dismiss,
            )
            Kind.ReplyVoice -> {
                val saved = ReplyVoiceSettings("local", "", hasKey = false)
                ReplyVoiceEditorSheet(remember { ReplyVoiceEditor("Mac", { saved }, { saved }, { emptyList() }) }, onDismiss = dismiss)
            }
        }
    }

    @OptIn(kotlinx.coroutines.DelicateCoroutinesApi::class)
    private fun review() {
        GlobalScope.launch(Dispatchers.Main.immediate, CoroutineStart.UNDISPATCHED) { memo.analyze(local = true) }
    }

    private fun openSheet(settle: Boolean = true): View {
        onMain { closings = 0; onClosed = { open = false }; round++; open = true }
        check(waitFor(10_000) { windows() > 1 }) { "the sheet did not open" }
        if (settle) {
            SystemClock.sleep(OPENING_MILLIS)
            check(onMain { windows() > 1 }) { "the sheet closed by itself as it opened" }
            // Without the focus, Back goes elsewhere and the screen reads as another window.
            check(waitFor(FOCUS_MILLIS) { windows() > 1 && sheetWindow().hasWindowFocus() }) { "the sheet is gone or does not have the focus: ${focus()}" }
        }
        return onMain { sheetWindow() }
    }

    /** Which window has the focus, as Android says it. */
    private fun focus(): String = instrumentation.uiAutomation.executeShellCommand("dumpsys window displays").let { output ->
        ParcelFileDescriptor.AutoCloseInputStream(output).bufferedReader().useLines { lines ->
            lines.map { it.trim() }.filter { it.startsWith("mCurrentFocus") || it.startsWith("mFocusedApp") }.distinct().joinToString()
        }
    }

    /** How many frames the sheet takes to close, with nothing else moving. */
    private fun measureClosing(): Int {
        val window = openSheet()
        var frames = 0
        fun count() {
            if (!open) return
            frames++
            afterFrames(1) { count() }
        }
        onMain {
            tapAbove(window)
            count()
        }
        check(waitFor(CLOSING_MILLIS) { !open }) { "the sheet did not close with nothing else moving" }
        leave()
        return frames
    }

    /** Every frame of the closing and a few more, or only those around its end. */
    private fun lastFrames(all: Boolean) = (if (all) 0 else (closingFrames - 6).coerceAtLeast(0))..closingFrames + 4

    private fun leave() {
        onMain { open = false }
        check(waitFor(3_000) { windows() <= 1 }) { "the sheet's window did not go" }
    }

    private fun Kind.closesOnce(how: String, close: (View) -> Unit) {
        val window = openSheet()
        close(window)
        waitFor(CLOSING_MILLIS) { !open }
        SystemClock.sleep(LATE_MILLIS)
        assertEquals("$name closings by $how", 1, closings)
        leave()
    }

    private fun windows(): Int = WindowInspector.getGlobalWindowViews().size

    private fun sheetWindow(): View = WindowInspector.getGlobalWindowViews().last()

    private fun <T> onMain(block: () -> T): T {
        var result: Result<T>? = null
        instrumentation.runOnMainSync { result = runCatching(block) }
        return result!!.getOrThrow()
    }

    private fun waitFor(timeoutMillis: Long, condition: () -> Boolean): Boolean {
        val end = SystemClock.uptimeMillis() + timeoutMillis
        while (!onMain(condition)) {
            if (SystemClock.uptimeMillis() > end) return false
            SystemClock.sleep(16)
        }
        return true
    }

    // Input

    /** Compose does not answer a search by text, so the tree is walked. */
    private fun AccessibilityNodeInfo?.andBelow(): Sequence<AccessibilityNodeInfo> = sequence {
        val node = this@andBelow ?: return@sequence
        yield(node)
        for (index in 0 until node.childCount) yieldAll(node.getChild(index).andBelow())
    }

    /** Where [text] is on the screen; null when it is not on it. */
    private fun onScreen(text: String): Rect? {
        val end = SystemClock.uptimeMillis() + 1_500
        val screen = instrumentation.targetContext.resources.displayMetrics
        do {
            val found = instrumentation.uiAutomation.rootInActiveWindow.andBelow()
                .filter { it.text?.toString() == text && it.isVisibleToUser }
                .map { node -> Rect().also(node::getBoundsInScreen) }
                .firstOrNull { !it.isEmpty && it.centerY() in 0 until screen.heightPixels }
            if (found != null) return found
            SystemClock.sleep(50)
        } while (SystemClock.uptimeMillis() < end)
        return null
    }

    /** The middle of the handle, over the row of 48 dp that [title] is in. */
    private fun Kind.handle(): Pair<Float, Float> {
        val button = checkNotNull(onScreen(title)) { "$name is not on the screen" }
        val density = instrumentation.targetContext.resources.displayMetrics
        return density.widthPixels / 2f to button.top - 38 * density.density
    }

    /** The title row, which belongs to the sheet's content. */
    private fun Kind.content(): Pair<Float, Float> {
        val button = checkNotNull(onScreen(title)) { "$name is not on the screen" }
        return instrumentation.targetContext.resources.displayMetrics.widthPixels / 2f to button.exactCenterY()
    }

    private fun back() = instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)

    /** Taps the dimmed area over the sheet. */
    private fun tapAbove(window: View) = window.locationOnScreen().let { (left, top) -> tap(window, left + window.width / 2f, top + window.height * 0.08f) }

    private fun tap(window: View, x: Float, y: Float) {
        val now = SystemClock.uptimeMillis()
        touch(window, MotionEvent.ACTION_DOWN, now, now, x, y)
        touch(window, MotionEvent.ACTION_UP, now, now + 10, x, y)
    }

    private fun drag(window: View, from: Pair<Float, Float>, by: Int, steps: Int, holdMillis: Long = 0, back: Boolean = false, held: () -> Unit = {}, beforeBack: () -> Unit = {}) {
        val (x, y) = from
        val start = SystemClock.uptimeMillis()
        fun move(action: Int, at: Float) = onMain { touch(window, action, start, SystemClock.uptimeMillis(), x, at) }
        move(MotionEvent.ACTION_DOWN, y)
        for (step in 1..steps) {
            SystemClock.sleep(16)
            move(MotionEvent.ACTION_MOVE, y + by * step / steps)
        }
        onMain(held)
        SystemClock.sleep(holdMillis)
        onMain(beforeBack)
        if (back) for (step in steps downTo 0) {
            SystemClock.sleep(16)
            move(MotionEvent.ACTION_MOVE, y + by * step / steps)
        }
        // At rest before it lifts, so going back up is not a fling.
        if (back) SystemClock.sleep(200)
        move(MotionEvent.ACTION_UP, if (back) y else y + by)
    }

    private fun View.locationOnScreen(): IntArray = IntArray(2).also(::getLocationOnScreen)

    /** [x] and [y] are places on the screen. */
    private fun touch(window: View, action: Int, down: Long, at: Long, x: Float, y: Float) {
        val (left, top) = window.locationOnScreen()
        val event = MotionEvent.obtain(down, at, action, x - left, y - top, 0)
        window.dispatchTouchEvent(event)
        event.recycle()
    }

    private fun afterFrames(count: Int, block: () -> Unit) {
        if (count == 0) block() else Choreographer.getInstance().postFrameCallback { afterFrames(count - 1, block) }
    }

    /** Gives the sheet's own window a keyboard of [height] pixels. */
    private fun keyboard(window: View, height: Int) {
        val insets = WindowInsetsCompat.Builder()
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, height))
            .setVisible(WindowInsetsCompat.Type.ime(), height > 0)
            .build()
        ViewCompat.dispatchApplyWindowInsets(window, insets)
    }

    private companion object {
        const val KEYBOARD = 600

        const val CATCHES = 6
        const val TRIES = 3

        /** Past the end of the opening animation. */
        const val OPENING_FRAMES = 34
        const val OPENING_MILLIS = 700L
        const val SETTLING_MILLIS = 300L
        const val FOCUS_MILLIS = 5_000L

        /** A kept sheet waits a moment, then opens again: by now it moves. */
        const val RETURNING_MILLIS = 300L
        const val CLOSING_MILLIS = 1_200L

        /** Long enough for a second report to come. */
        const val LATE_MILLIS = 300L
    }
}
