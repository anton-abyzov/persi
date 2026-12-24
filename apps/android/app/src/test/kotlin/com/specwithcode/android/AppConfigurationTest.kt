package com.specwithcode.android

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

/** Reads the app's manifest and XML resources as shipped, so a configuration a feature needs cannot go missing. */
class AppConfigurationTest {
    private val androidNs = "http://schemas.android.com/apk/res/android"

    private fun xml(path: String): Element {
        // Gradle runs unit tests from the module folder.
        val file = File(path)
        val factory = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        return factory.newDocumentBuilder().parse(file).documentElement
    }

    private fun Element.children(tag: String): List<Element> {
        val nodes = getElementsByTagName(tag)
        return (0 until nodes.length).map { nodes.item(it) as Element }
    }

    @Test
    fun manifestDeclaresTheAudioSettingsPermissionTheLiveVoicePathUses() {
        // AndroidLiveAudio sets MODE_IN_COMMUNICATION, the speakerphone and Bluetooth SCO; Android
        // ignores each of those calls from an app without MODIFY_AUDIO_SETTINGS.
        val permissions = xml("src/main/AndroidManifest.xml").children("uses-permission")
            .map { it.getAttributeNS(androidNs, "name") }
        assertTrue(permissions.toString(), "android.permission.MODIFY_AUDIO_SETTINGS" in permissions)
    }
}
