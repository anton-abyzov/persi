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

    @Test
    fun noOptionalHardwareNarrowsTheDevicesTheAppInstallsOn() {
        // CAMERA and RECORD_AUDIO each imply a required hardware feature unless the manifest says
        // otherwise; scanning, Talk and memos are optional, so neither may drop a device on Play.
        val optional = xml("src/main/AndroidManifest.xml").children("uses-feature")
            .filter { it.getAttributeNS(androidNs, "required") == "false" }
            .map { it.getAttributeNS(androidNs, "name") }
        assertTrue(optional.toString(), "android.hardware.camera" in optional)
        assertTrue(optional.toString(), "android.hardware.microphone" in optional)
    }

    @Test
    fun deviceAndAccountBoundPreferencesStayOutOfEveryBackup() {
        // phone.xml: machine ids, seats, last opened thread, voice trace. talk.xml: whether Talk asked
        // for notifications. Both are bound to this phone and its account, as credentials are.
        // device_requests.xml: dismissed device requests; approval_block.xml: the hidden approval
        // codes block; linked-projects.xml: prompt memory keyed by machine. All name machines or
        // account sessions this phone paired, which a new phone never did.
        val bound = listOf(
            "credentials.xml", "connect.xml", "agent_alerts.xml", "agent_activity.xml", "phone.xml", "talk.xml",
            "device_requests.xml", "approval_block.xml", "linked-projects.xml",
        )
        val legacy = xml("src/main/res/xml/backup_rules.xml")
        val modern = xml("src/main/res/xml/data_extraction_rules.xml")
        val sections = mapOf(
            "full-backup-content" to legacy,
            "cloud-backup" to modern.children("cloud-backup").single(),
            "device-transfer" to modern.children("device-transfer").single(),
        )
        for ((name, section) in sections) {
            val excluded = section.children("exclude")
                .filter { it.getAttribute("domain") == "sharedpref" }
                .map { it.getAttribute("path") }
            for (file in bound) assertTrue("$name keeps $file in the backup: $excluded", file in excluded)
        }
    }
}
