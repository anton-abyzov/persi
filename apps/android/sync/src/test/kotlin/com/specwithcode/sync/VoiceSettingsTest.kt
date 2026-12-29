package com.specwithcode.sync

import com.specwithcode.wire.LiveUnavailable
import com.specwithcode.wire.LiveVoice
import com.specwithcode.wire.ReplyVoiceEdit
import com.specwithcode.wire.VoiceSpend
import com.specwithcode.wire.VoiceStatus
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Port of the iOS `VoiceSettingsStoreTests` that apply on Android (Talk while locked is iPhone
 * only) and the `VoiceEngineResolver` notices.
 */
class VoiceSettingsTest {
    @Test fun replyVoiceChoicesUseOnlyTheAccountVoiceId() {
        assertEquals("sarah", ReplyVoiceEdit.accountVoiceId("elevenlabs:sarah"))
        assertNull(ReplyVoiceEdit.accountVoiceId("gpt:marin"))
    }

    @Test fun builtInByDefault() {
        val settings = VoiceSettings(MemoryPhonePreferences())
        assertEquals(VoiceEngineChoice.BuiltIn, settings.engine)
        assertFalse(settings.engineChosen)
        assertNull(settings.liveVoiceId)
    }

    @Test fun choicesAreKept() {
        val store = MemoryPhonePreferences()
        val settings = VoiceSettings(store)
        settings.engine = VoiceEngineChoice.GptLive
        settings.liveVoiceId = "gpt:cedar"
        val again = VoiceSettings(store)
        assertEquals(VoiceEngineChoice.GptLive, again.engine)
        assertTrue(again.engineChosen)
        assertEquals("gpt:cedar", again.liveVoiceId)
        assertEquals("gptLive", store.string(VoiceSettings.ENGINE_KEY))
    }

    @Test fun anUnknownEngineFallsBackToBuiltIn() {
        val store = MemoryPhonePreferences()
        store.setString(VoiceSettings.ENGINE_KEY, "gemini")
        assertEquals(VoiceEngineChoice.BuiltIn, VoiceSettings(store).engine)
        assertFalse(VoiceSettings(store).engineChosen)
    }

    @Test fun spendReadsInDollars() {
        assertEquals("$1.20 of $10.00 this month", VoiceSpend(usedCents = 120, limitCents = 1000).label)
        assertEquals("$0.05 of $10.00 this month", VoiceSpend(usedCents = 5, limitCents = 1000).label)
    }

    @Test fun theConsentLineNamesOpenAIAndTheOwnersKeyAndThisPhone() {
        assertTrue(VoiceSettings.CONSENT_LINE.contains("OpenAI"))
        assertTrue(VoiceSettings.CONSENT_LINE.contains("your own OpenAI key"))
        assertTrue(VoiceSettings.CONSENT_LINE.contains("this phone"))
        assertFalse(VoiceSettings.CONSENT_LINE.contains("iPhone"))
    }

    @Test fun readyFlagsFollowTheComputer() {
        val settings = VoiceSettings(MemoryPhonePreferences())
        assertFalse(settings.gptLiveReady, "Nothing is ready before the computer says so")
        settings.engine = VoiceEngineChoice.GptLive
        assertEquals(VoiceEngineChoice.BuiltIn, settings.effectiveEngine)
        settings.take(VoiceStatusAnswer.Answered(VoiceStatus(liveKeySaved = true, liveAvailable = true, monthlySpentUsd = 3.0, monthlyCapUsd = 20.0, lockedPhoneVoice = true)))
        assertTrue(settings.gptLiveReady)
        assertEquals(VoiceEngineChoice.GptLive, settings.effectiveEngine)
        assertEquals("$3.00 of $20.00 this month", settings.spend?.label)
    }

    @Test fun aFailedCallReadsAsUnavailableAndOfflineKeepsTheLastAnswer() {
        val settings = VoiceSettings(MemoryPhonePreferences())
        val ready = VoiceStatus(liveKeySaved = true, liveAvailable = true, lockedPhoneVoice = false)
        settings.take(VoiceStatusAnswer.Answered(ready))
        settings.take(VoiceStatusAnswer.None)
        assertEquals(ready, settings.status, "Offline for a moment is not a no")
        settings.take(VoiceStatusAnswer.Failed)
        assertEquals(VoiceStatus.Unavailable, settings.status)
    }

    @Test fun anEngineNeverChosenBecomesLiveOnceTheComputerHasItAndAChoiceStays() {
        val ready = VoiceStatus(liveKeySaved = true, liveAvailable = true, monthlySpentUsd = 0.0, monthlyCapUsd = 10.0, sessionLimitMinutes = 20.0, lockedPhoneVoice = false)
        val fresh = VoiceSettings(MemoryPhonePreferences())
        assertTrue(!fresh.engineChosen && fresh.engine == VoiceEngineChoice.BuiltIn)
        fresh.apply(ready)
        assertTrue(fresh.engineChosen && fresh.engine == VoiceEngineChoice.GptLive)

        val store = MemoryPhonePreferences()
        val chosen = VoiceSettings(store)
        chosen.engine = VoiceEngineChoice.BuiltIn
        chosen.apply(ready)
        assertEquals(VoiceEngineChoice.BuiltIn, chosen.engine, "a person's Built-in choice stays")
        assertTrue(VoiceSettings(store).engineChosen)
    }

    @Test fun theChosenVoiceReadsByItsName() {
        val settings = VoiceSettings(MemoryPhonePreferences())
        assertEquals("Default", settings.liveVoiceLabel)
        settings.apply(FixtureVoice.status)
        assertEquals("Marin", settings.liveVoiceLabel, "Nothing chosen is the computer's default")
        settings.liveVoiceId = "elevenlabs:sample-sarah"
        assertEquals("Sarah", settings.liveVoiceLabel)
        settings.liveVoiceId = "elevenlabs:gone"
        assertEquals("Default", settings.liveVoiceLabel)
    }

    @Test fun eachFallbackHasItsNoticeAndNoneNamesAnIPhone() {
        assertEquals("GPT-Live is not set up on your computer. Using built-in voice.", VoiceEngineResolver.notice(LiveUnavailable.NotSetUp))
        assertEquals("Your computer is not reachable for GPT-Live. Using built-in voice.", VoiceEngineResolver.notice(LiveUnavailable.Unreachable))
        assertEquals("You reached this month's GPT-Live limit. Using built-in voice.", VoiceEngineResolver.notice(LiveUnavailable.SpendLimit))
        assertEquals("This GPT-Live session reached its time limit. Using built-in voice.", VoiceEngineResolver.notice(LiveUnavailable.SessionLimit))
        assertEquals("GPT-Live is not available on this phone yet. Using built-in voice.", VoiceEngineResolver.notice(LiveUnavailable.Unsupported))
        for (reason in LiveUnavailable.entries) {
            assertFalse(VoiceEngineResolver.notice(reason).contains("iPhone"), reason.name)
            assertFalse(VoiceEngineResolver.endNotice(reason)?.contains("iPhone") ?: false, reason.name)
        }
    }

    @Test fun onlyLimitsAndALostConnectionAreSaidAtTheEnd() {
        assertEquals("You reached this month's GPT-Live limit.", VoiceEngineResolver.endNotice(LiveUnavailable.SpendLimit))
        assertEquals("This GPT-Live session reached its time limit.", VoiceEngineResolver.endNotice(LiveUnavailable.SessionLimit))
        assertEquals("Lost the connection to your computer.", VoiceEngineResolver.endNotice(LiveUnavailable.Unreachable))
        for (silent in listOf(LiveUnavailable.NotSetUp, LiveUnavailable.Unsupported, LiveUnavailable.PhoneUnreachable, LiveUnavailable.PhoneIncompatible, LiveUnavailable.PhoneSuspended)) {
            assertNull(VoiceEngineResolver.endNotice(silent), silent.name)
        }
    }

    @Test fun resolveFallsBackOnlyForAChosenLiveEngine() {
        assertEquals(ResolvedVoiceEngine(VoiceEngineChoice.BuiltIn), VoiceEngineResolver.resolve(VoiceEngineChoice.BuiltIn, LiveUnavailable.NotSetUp))
        assertEquals(ResolvedVoiceEngine(VoiceEngineChoice.GptLive), VoiceEngineResolver.resolve(VoiceEngineChoice.GptLive, null))
        assertEquals(VoiceEngineChoice.BuiltIn, VoiceEngineResolver.resolve(VoiceEngineChoice.GptLive, LiveUnavailable.SpendLimit).engine)
    }

    @Test fun anUnknownLiveVoiceProviderIsListedAsGptLive() {
        val voices = listOf(LiveVoice("future:x", "X", LiveVoice.Provider.GptLive))
        val settings = VoiceSettings(MemoryPhonePreferences())
        settings.apply(VoiceStatus(liveKeySaved = true, liveAvailable = true, lockedPhoneVoice = false, voices = voices))
        assertEquals(voices, settings.voices)
    }
}
