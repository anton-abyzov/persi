package com.specwithcode.sync

/** Where a recognizer runs, which decides which hint words it may be given ([RecognizerHints]). */
enum class RecognizerKind {
    /** The phone's own recognizer (`SpeechRecognizer.createOnDeviceSpeechRecognizer`): nothing leaves the phone. */
    OnDevice,

    /** The phone's system recognition service (`SpeechRecognizer.createSpeechRecognizer`): it may use the network. */
    System,

    /** The person's own computer (Scribe through the voice computer). */
    OwnComputer,
    ;

    companion object {
        /** The kind of Android recognizer a phrase opens: on-device when the phone has one for it, else the system service. */
        fun android(onDevice: Boolean): RecognizerKind = if (onDevice) OnDevice else System
    }
}

/**
 * Which hint words a recognizer may be given. The person's own titles (projects, chats, Persi's
 * seat, machine names, anything from their data) go only to a recognizer on this phone or to
 * their own computer. A system recognizer, which may send what it is given over the network,
 * gets the product's fixed words only. Spelling fixes after recognition run on the phone and
 * still use every title ([HeardText.corrected]).
 *
 * The iPhone differs: it gives its recognizer every hint as `contextualStrings` and asks for
 * on-device recognition only where the language supports it (`requiresOnDeviceRecognition`).
 */
object RecognizerHints {
    /** The product's fixed words: [HeardText.hints] and what dictation has always sent. Nothing from the person's data. */
    val product: Set<String> = (HeardText.hints + listOf("Persi", "SpecWeave", "SpecWithCode", "coordinator", "increment"))
        .map { it.lowercase() }
        .toSet()

    /** [hints] as [kind] may hear them, at most [HeardText.MAX_HINTS]. */
    fun forRecognizer(kind: RecognizerKind, hints: List<String>): List<String> {
        val allowed = when (kind) {
            RecognizerKind.OnDevice, RecognizerKind.OwnComputer -> hints
            RecognizerKind.System -> hints.filter { it.lowercase() in product }
        }
        return allowed.take(HeardText.MAX_HINTS)
    }
}
