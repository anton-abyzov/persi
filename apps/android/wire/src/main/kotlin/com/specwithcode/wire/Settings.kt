package com.specwithcode.wire

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.nullable
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** `server.getSettings` (and `ServerConfig.settings`): the subset the app reads. The rest are ignored. */
@Serializable(with = ServerSettingsSerializer::class)
data class ServerSettings(
    val defaultRuntimeMode: RuntimeMode? = null,
    val defaultModelSelection: ModelSelection? = null,
    val textGenerationModelSelection: ModelSelection? = null,
    val sidebarProjectOrder: SidebarProjectOrder? = null,
    /** Configured provider instances by instance id. */
    val providerInstances: Map<String, ProviderInstanceInfo> = emptyMap(),
    val defaultThreadEnvMode: ThreadEnvMode? = null,
    val environmentIcon: String? = null,
    /** The user's short names for every machine in the fleet, by environment id. Older servers omit it. */
    val machineNicknames: Map<String, MachineNicknameEntry> = emptyMap(),
    /** Whether Persi, the personal assistant, is shown. Off by default; older servers omit it. */
    val aideEnabled: Boolean = false,
    /** Suggested prompts: "all", "native" (the provider's own only) or "off". */
    val promptSuggestions: String = "all",
    /** How agents write replies: "concise" or "detailed". Null on servers that predate it. Kept raw so new values pass through. */
    val responseStyle: String? = null,
    /** Each project's own overrides of project-scoped settings, by project id. Only the keys the app reads are kept. */
    val projectSettingsOverrides: Map<String, ProjectSettingsOverrides> = emptyMap(),
    /** The reply voice: provider, ElevenLabs voice and whether a key is saved. Older servers omit it. */
    val voice: ReplyVoiceSettings? = null,
)

object ServerSettingsSerializer : ObjectSerializer<ServerSettings>("ServerSettings") {
    override fun JsonReader.read() = ServerSettings(
        defaultRuntimeMode = opt("defaultRuntimeMode"),
        defaultModelSelection = lenient("defaultModelSelection"),
        textGenerationModelSelection = lenient("textGenerationModelSelection"),
        sidebarProjectOrder = lenient("sidebarProjectOrder"),
        providerInstances = lenientMap("providerInstances"),
        defaultThreadEnvMode = opt("defaultThreadEnvMode"),
        environmentIcon = lenient("environmentIcon"),
        machineNicknames = lenientMap("machineNicknames"),
        aideEnabled = lenient<Boolean>("aideEnabled") ?: false,
        promptSuggestions = lenient<String>("promptSuggestions") ?: "all",
        responseStyle = lenient<String>("responseStyle"),
        projectSettingsOverrides = lenientMap("projectSettingsOverrides"),
        voice = lenient("voice"),
    )

    /** Drops a malformed entry rather than failing the whole settings snapshot. */
    private inline fun <reified T> JsonReader.lenientMap(key: String): Map<String, T> {
        val raw = element(key) as? JsonObject ?: return emptyMap()
        return raw.mapNotNull { (id, value) ->
            try {
                id to json.decodeFromJsonElement(kotlinx.serialization.serializer<T>(), value)
            } catch (_: IllegalArgumentException) {
                null
            }
        }.toMap()
    }

    override fun JsonWriter.write(value: ServerSettings) {
        put("defaultRuntimeMode", value.defaultRuntimeMode)
        put("defaultModelSelection", value.defaultModelSelection)
        put("textGenerationModelSelection", value.textGenerationModelSelection)
        put("sidebarProjectOrder", value.sidebarProjectOrder)
        put("providerInstances", value.providerInstances)
        put("defaultThreadEnvMode", value.defaultThreadEnvMode)
        put("environmentIcon", value.environmentIcon)
        put("machineNicknames", value.machineNicknames)
        put("aideEnabled", value.aideEnabled)
        put("promptSuggestions", value.promptSuggestions)
        put("responseStyle", value.responseStyle)
        if (value.projectSettingsOverrides.isNotEmpty()) put("projectSettingsOverrides", value.projectSettingsOverrides)
        put("voice", value.voice)
    }
}

/**
 * `ServerSettings.voice`, read-only. Only the presence of the server's redacted ElevenLabs key
 * is kept, never its value.
 */
@Serializable(with = ReplyVoiceSettingsSerializer::class)
data class ReplyVoiceSettings(
    val provider: String,
    val elevenLabsVoiceId: String = "",
    val hasKey: Boolean = false,
)

object ReplyVoiceSettingsSerializer : ObjectSerializer<ReplyVoiceSettings>("ReplyVoiceSettings") {
    /** What the server shows for a saved key. */
    const val REDACTED_KEY = "\u2022\u2022\u2022\u2022\u2022\u2022"

    override fun JsonReader.read() = ReplyVoiceSettings(
        provider = string("provider"),
        elevenLabsVoiceId = optString("elevenLabsVoiceId") ?: "",
        hasKey = !optString("elevenLabsApiKey").isNullOrEmpty(),
    )

    override fun JsonWriter.write(value: ReplyVoiceSettings) {
        put("provider", value.provider)
        put("elevenLabsVoiceId", value.elevenLabsVoiceId)
        put("elevenLabsApiKey", if (value.hasKey) REDACTED_KEY else "")
    }
}

/**
 * One reply-voice edit for `server.updateSettings` `{patch:{voice:{<one field>}}}`. It carries
 * exactly one field, so changing the provider or voice never resends a key.
 */
sealed interface ReplyVoiceEdit {
    data class Provider(val provider: String) : ReplyVoiceEdit
    data class Key(val elevenLabsApiKey: String) : ReplyVoiceEdit
    data class Voice(val elevenLabsVoiceId: String) : ReplyVoiceEdit

    /** The one member this edit sends. */
    val field: Pair<String, String>
        get() = when (this) {
            is Provider -> "provider" to provider
            is Key -> "elevenLabsApiKey" to elevenLabsApiKey
            is Voice -> "elevenLabsVoiceId" to elevenLabsVoiceId
        }

    companion object {
        /** The account voice id inside a live voice id `elevenlabs:<id>`, or null for any other id. */
        fun accountVoiceId(liveVoiceId: String): String? {
            val prefix = "elevenlabs:"
            return if (liveVoiceId.startsWith(prefix) && liveVoiceId.length > prefix.length) liveVoiceId.removePrefix(prefix) else null
        }
    }
}

object ReplyVoiceEditSerializer : ObjectSerializer<ReplyVoiceEdit>("ReplyVoiceEdit") {
    override fun JsonReader.read(): ReplyVoiceEdit =
        optString("provider")?.let { ReplyVoiceEdit.Provider(it) }
            ?: optString("elevenLabsApiKey")?.let { ReplyVoiceEdit.Key(it) }
            ?: optString("elevenLabsVoiceId")?.let { ReplyVoiceEdit.Voice(it) }
            ?: throw WireDecodingException("Expected one reply voice field")

    override fun JsonWriter.write(value: ReplyVoiceEdit) {
        val (key, text) = value.field
        put(key, text)
    }
}

/** One project's entry of `ServerSettings.projectSettingsOverrides`: the keys the app reads. A missing key inherits. */
@Serializable
data class ProjectSettingsOverrides(
    /** "concise" or "detailed"; null inherits the machine's `responseStyle`. */
    val responseStyle: String? = null,
)

/**
 * One project's entry of `ServerSettingsPatch.projectSettingsOverrideChanges`: [clear] removes
 * those overrides so the keys inherit again, then [set] writes each listed value. Keys it does
 * not name keep their saved value. Send only to servers reporting the
 * `projectSettingsOverrideChanges` capability.
 */
@Serializable
data class ProjectSettingsOverrideChange(
    val set: ProjectSettingsOverrides? = null,
    val clear: List<String>? = null,
)

/**
 * One entry of `ServerSettings.machineNicknames`. An empty name means the machine's default
 * short name; its stamp still lets a reset beat an older rename.
 */
@Serializable
data class MachineNicknameEntry(
    val name: String,
    /** ISO 8601; the newest entry wins when machines disagree. */
    val updatedAt: String,
    /** The colour picked for the machine; null until someone picks one, or for a hue this build does not know. */
    @Serializable(with = LenientMachineColor::class) val color: MachineColor? = null,
    /**
     * When the colour was chosen, where a merge carried it onto a newer entry that states none.
     * The phone's own; machines never send it. Null means [updatedAt].
     */
    @Serializable(with = LenientString::class) val colorUpdatedAt: String? = null,
)

/**
 * The eight hues a machine can wear, in the order the contract lists them
 * (`MACHINE_COLOR_IDS`): a default colour depends on that order.
 */
@Serializable
enum class MachineColor(val rawValue: String) {
    @SerialName("violet") Violet("violet"),
    @SerialName("teal") Teal("teal"),
    @SerialName("amber") Amber("amber"),
    @SerialName("rose") Rose("rose"),
    @SerialName("blue") Blue("blue"),
    @SerialName("green") Green("green"),
    @SerialName("orange") Orange("orange"),
    @SerialName("slate") Slate("slate"),
}

/**
 * A colour that reads as null when it is missing, null or a hue this build does not know. Not a
 * [LenientSerializer]: an enum descriptor makes the streaming decoder consume the value first.
 */
object LenientMachineColor : KSerializer<MachineColor?> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("LenientMachineColor", PrimitiveKind.STRING).nullable

    override fun deserialize(decoder: Decoder): MachineColor? {
        val element = (decoder as? JsonDecoder)?.decodeJsonElement() ?: return null
        return element.stringValue?.let { raw -> MachineColor.entries.firstOrNull { it.rawValue == raw } }
    }

    override fun serialize(encoder: Encoder, value: MachineColor?) {
        val output = encoder as? JsonEncoder ?: throw SerializationException("Wire types encode to JSON only")
        output.encodeJsonElement(if (value == null) JsonNull else JsonPrimitive(value.rawValue))
    }
}

/** The user's order of the projects list on one host: pinned first, then the rest. */
@Serializable
data class SidebarProjectOrder(
    val pinned: List<String> = emptyList(),
    val unpinned: List<String> = emptyList(),
    /** The `environmentId:projectId` members of each pinned project. */
    val pinnedMembers: Map<String, List<String>>? = null,
)

/** One entry of `ServerSettings.providerInstances`: its name and whether it is on. */
@Serializable
data class ProviderInstanceInfo(
    val driver: String,
    val displayName: String? = null,
    val enabled: Boolean? = null,
)

/** `server.updateSettings` patch. Every key is optional; omitted keys stay unchanged. */
@Serializable(with = ServerSettingsPatchSerializer::class)
data class ServerSettingsPatch(
    val defaultRuntimeMode: RuntimeMode? = null,
    /** [Nullable.Null] clears the default model. */
    val defaultModelSelection: Nullable<ModelSelection>? = null,
    /** Replaces the whole order; send both lists. */
    val sidebarProjectOrder: SidebarProjectOrder? = null,
    /** Per-key project override edits, by project id. Only for servers with the `projectSettingsOverrideChanges` capability. */
    val projectSettingsOverrideChanges: Map<String, ProjectSettingsOverrideChange>? = null,
    /** One reply-voice field. */
    val voice: ReplyVoiceEdit? = null,
) {
    val isEmpty: Boolean
        get() = defaultRuntimeMode == null && defaultModelSelection == null && sidebarProjectOrder == null &&
            projectSettingsOverrideChanges.isNullOrEmpty() && voice == null
}

object ServerSettingsPatchSerializer : ObjectSerializer<ServerSettingsPatch>("ServerSettingsPatch") {
    override fun JsonReader.read() = ServerSettingsPatch(
        opt("defaultRuntimeMode"),
        nullable("defaultModelSelection"),
        opt("sidebarProjectOrder"),
        opt("projectSettingsOverrideChanges"),
        opt("voice", ReplyVoiceEditSerializer),
    )

    override fun JsonWriter.write(value: ServerSettingsPatch) {
        put("defaultRuntimeMode", value.defaultRuntimeMode)
        putNullable("defaultModelSelection", value.defaultModelSelection)
        put("sidebarProjectOrder", value.sidebarProjectOrder)
        put("projectSettingsOverrideChanges", value.projectSettingsOverrideChanges)
        put("voice", value.voice, ReplyVoiceEditSerializer)
    }
}

/** Payload of `server.updateSettings`. */
@Serializable
data class UpdateServerSettingsInput(val patch: ServerSettingsPatch)
