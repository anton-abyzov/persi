package com.specwithcode.sync

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap

/**
 * Small values kept on this phone between launches: which machine Persi opens on, each
 * project's default coordinator, the last opened chat and personal continuations in flight.
 * The app implements it on SharedPreferences; tests and sample data use [MemoryPhonePreferences],
 * which lasts as long as the object.
 */
interface PhonePreferences {
    fun string(key: String): String?

    /** Null removes the key. */
    fun setString(key: String, value: String?)
}

/** [PhonePreferences] in memory, for tests, sample data and an engine built without storage. */
class MemoryPhonePreferences : PhonePreferences {
    private val values = ConcurrentHashMap<String, String>()

    override fun string(key: String): String? = values[key]

    override fun setString(key: String, value: String?) {
        if (value == null) values.remove(key) else values[key] = value
    }
}

private val storeJson = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }

/** `env\nproject`, as the iPhone keeps a project reference in its defaults. */
internal fun encodeRef(ref: ProjectRef): String = "${ref.environmentId}\n${ref.projectId}"

internal fun decodeRef(value: String?): ProjectRef? {
    val parts = value?.split("\n", limit = 2) ?: return null
    return if (parts.size == 2) ProjectRef(parts[0], parts[1]) else null
}

private fun refs(element: JsonElement?): Map<String, ProjectRef> {
    val obj = element as? JsonObject ?: return emptyMap()
    return obj.mapNotNull { (key, value) -> decodeRef((value as? JsonPrimitive)?.contentOrNull)?.let { key to it } }.toMap()
}

private fun JsonObject.refsObject(refs: Map<String, ProjectRef>): JsonObject = JsonObject(refs.mapValues { JsonPrimitive(encodeRef(it.value)) })

/**
 * Which machine a linked Persi opens on, kept on this phone (1885): the machine the person
 * chose, and the one automatic used last so it does not change because another machine answers
 * first on the next launch. Stored as JSON `{"picks":{link:"env\nproject"},"last":{...}}` under
 * [KEY]. With no preferences it lasts as long as the store. Not thread-safe: the engine uses it
 * from its own lane.
 */
class AideSeatStore(private val preferences: PhonePreferences?) {
    // Read on first use, on the engine's thread: the engine is built on the main thread at app
    // start, and the first read of a preferences file waits for it to load from disk.
    private var loaded: AideLink.Choice? = null

    val choice: AideLink.Choice
        get() = loaded ?: load(preferences).also { loaded = it }

    /** Writes only a change, so a publish that settles nothing costs nothing. */
    fun save(next: AideLink.Choice) {
        if (next == choice) return
        loaded = next
        preferences?.setString(KEY, encode(next))
    }

    companion object {
        const val KEY = "swc.aideSeats"

        fun encode(choice: AideLink.Choice): String = buildJsonObject {
            put("picks", JsonObject(emptyMap()).refsObject(choice.picks))
            put("last", JsonObject(emptyMap()).refsObject(choice.last))
        }.toString()

        fun decode(text: String?): AideLink.Choice {
            text ?: return AideLink.Choice()
            val obj = runCatching { storeJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return AideLink.Choice()
            return AideLink.Choice(refs(obj["picks"]), refs(obj["last"]))
        }

        private fun load(preferences: PhonePreferences?): AideLink.Choice = decode(preferences?.string(KEY))
    }
}

/**
 * Which coordinator a project's row opens on this phone ("Default on this phone"). A separate
 * view or a restored chat never changes it. Kept under [KEY] as a JSON object of
 * [projectKey] to `env\nproject`; a linked Persi's choice lives in [AideSeatStore] instead.
 */
class CoordinatorPickStore(private val preferences: PhonePreferences = MemoryPhonePreferences()) {
    /** The saved copy, while it is still one of the project's copies. */
    fun pick(project: ProjectSummary): ProjectRef? {
        if (project.members.size <= 1) return null
        val ref = decodeRef(picks()[projectKey(project)]) ?: return null
        return if (project.contains(ref)) ref else null
    }

    fun save(ref: ProjectRef, project: ProjectSummary) {
        if (project.members.size <= 1 || !project.contains(ref)) return
        write(picks() + (projectKey(project) to encodeRef(ref)))
    }

    fun clear(project: ProjectSummary) {
        write(picks() - projectKey(project))
    }

    private fun picks(): Map<String, String> {
        val text = preferences.string(KEY) ?: return emptyMap()
        val obj = runCatching { storeJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return emptyMap()
        return obj.mapNotNull { (key, value) -> (value as? JsonPrimitive)?.contentOrNull?.let { key to it } }.toMap()
    }

    private fun write(all: Map<String, String>) {
        preferences.setString(KEY, JsonObject(all.mapValues { JsonPrimitive(it.value) }).toString())
    }

    companion object {
        const val KEY = "swc.coordinatorMachines"

        /** The linked project, else the shared folder, else the row's own copy, so a project keeps its pick whichever copy leads the row. */
        fun projectKey(project: ProjectSummary): String {
            project.logicalProjectId?.let { return "linked:$it" }
            project.members.mapNotNull { it.folder }.filter { it.isNotEmpty() }.minOrNull()?.let { return "folder:$it" }
            return "copy:${project.ref.environmentId}:${project.ref.projectId}"
        }
    }
}

/** The chat at the root of the main screen and the thread opened over it, kept so a cold start opens them again. */
data class LastOpened(val root: ChatTarget, val thread: ThreadRef? = null)

/**
 * Keeps the last opened chat under [KEY] as JSON. Only the live engine's app has one, so tests
 * and sample data never write it.
 */
class LastOpenedStore(private val preferences: PhonePreferences) {
    fun load(): LastOpened? = decode(preferences.string(KEY))

    fun save(value: LastOpened?) {
        preferences.setString(KEY, value?.let(::encode))
    }

    companion object {
        const val KEY = "swc.lastOpened"

        fun encode(value: LastOpened): String = buildJsonObject {
            put("root", target(value.root))
            value.thread?.let { put("thread", thread(it)) }
        }.toString()

        fun decode(text: String?): LastOpened? {
            text ?: return null
            val obj = runCatching { storeJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return null
            val root = (obj["root"] as? JsonObject)?.let(::target) ?: return null
            val thread = (obj["thread"] as? JsonObject)?.let(::thread)
            return LastOpened(root, thread)
        }

        private fun target(value: ChatTarget): JsonObject = buildJsonObject {
            when (value) {
                is ChatTarget.Aide -> {
                    put("kind", "aide")
                    put("environmentId", value.project.environmentId)
                    put("projectId", value.project.projectId)
                }
                is ChatTarget.Project -> {
                    put("kind", "project")
                    put("environmentId", value.project.environmentId)
                    put("projectId", value.project.projectId)
                }
                is ChatTarget.Thread -> {
                    put("kind", "thread")
                    put("environmentId", value.thread.environmentId)
                    put("threadId", value.thread.threadId)
                }
            }
        }

        private fun thread(value: ThreadRef): JsonObject = buildJsonObject {
            put("environmentId", value.environmentId)
            put("threadId", value.threadId)
        }

        private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull

        private fun target(obj: JsonObject): ChatTarget? {
            val env = obj.text("environmentId") ?: return null
            return when (obj.text("kind")) {
                "aide" -> obj.text("projectId")?.let { ChatTarget.Aide(ProjectRef(env, it)) }
                "project" -> obj.text("projectId")?.let { ChatTarget.Project(ProjectRef(env, it)) }
                "thread" -> obj.text("threadId")?.let { ChatTarget.Thread(ThreadRef(env, it)) }
                else -> null
            }
        }

        private fun thread(obj: JsonObject): ThreadRef? {
            val env = obj.text("environmentId") ?: return null
            return obj.text("threadId")?.let { ThreadRef(env, it) }
        }
    }
}
