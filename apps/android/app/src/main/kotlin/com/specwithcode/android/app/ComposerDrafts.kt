package com.specwithcode.android.app

import com.specwithcode.sync.ChatTarget
import com.specwithcode.sync.ModelDraft
import com.specwithcode.sync.OutgoingImage
import com.specwithcode.sync.ProjectRef
import com.specwithcode.sync.ThreadRef
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import java.io.File

/** One chat's unsent composer: its words, photos and model picks. Only [text] is written to disk. */
data class ChatDraft(
    val text: String = "",
    /** The last field edit [text] includes, so the field can tell a stale draft from a newer one. Memory only. */
    val edit: Long = 0,
    val photos: List<OutgoingImage> = emptyList(),
    val modelDraft: ModelDraft = ModelDraft(),
) {
    /** Nothing to keep, not even an edit number the open field still counts from. */
    val isEmpty: Boolean get() = text.isEmpty() && edit == 0L && photos.isEmpty() && modelDraft == ModelDraft()

    /** Everything gone but the edit number, so a field still open takes the clear as it takes a send's. */
    fun cleared(): ChatDraft = ChatDraft(edit = edit)
}

/**
 * Keeps unsent composer text in a file, so a draft survives the system ending the app in the
 * background. Only text: photos and model choices stay in memory. The file lives under
 * `noBackupFilesDir`, as drafts can hold pasted code or secrets. Only the app's own drafts have
 * one, so tests and sample data never write it. Ported from the iOS `ComposerDraftStore`.
 */
class ComposerDraftStore(private val file: File) {
    @Serializable
    private data class Entry(val kind: String, val environmentId: String, val id: String, val text: String)

    /** The saved drafts and their chats, newest first. */
    data class Saved(val drafts: Map<ChatTarget, String> = emptyMap(), val recent: List<ChatTarget> = emptyList())

    /** One reader or writer at a time: the composers' disk lane and a sign-out on its own thread share the file and its `.tmp`. */
    private val lock = Any()

    private val mutableForgets = MutableStateFlow(0)

    /**
     * How many times [forget] ran since the app opened. A save of drafts read or typed before the
     * latest one is refused, so a sign-out is never undone by a write already on its way.
     */
    val forgets: StateFlow<Int> = mutableForgets.asStateFlow()

    /**
     * Deletes every saved draft, from any thread and with or without a screen open, as the account
     * is left. Drafts still in memory hear of it through [forgets].
     */
    fun forget() {
        synchronized(lock) {
            mutableForgets.value++
            try {
                file.delete()
                File(file.parentFile, file.name + ".tmp").delete()
            } catch (_: Exception) {
                // Nothing can be written over it any more: saves from before this are refused.
            }
        }
    }

    /** What is saved; nothing when the file is missing or unreadable. */
    fun load(): Saved = synchronized(lock) { loadLocked() }

    private fun loadLocked(): Saved {
        val entries = try {
            if (!file.exists()) return Saved()
            json.decodeFromString(ListSerializer(Entry.serializer()), file.readText())
        } catch (_: Exception) {
            return Saved()
        }
        val drafts = LinkedHashMap<ChatTarget, String>()
        val recent = ArrayList<ChatTarget>()
        for (entry in entries.take(CHAT_LIMIT)) {
            val target = target(entry.kind, entry.environmentId, entry.id) ?: continue
            if (entry.text.isEmpty() || target in drafts) continue
            drafts[target] = entry.text
            recent += target
        }
        return Saved(drafts, recent)
    }

    /**
     * [recent] lists chats newest first; drafts not in it follow in a stable order. Nothing left
     * deletes the file. Drafts from before the [forgets] count they name are not written.
     */
    fun save(drafts: Map<ChatTarget, String>, recent: List<ChatTarget> = emptyList(), forgets: Int = this.forgets.value) {
        synchronized(lock) {
            if (forgets == mutableForgets.value) saveLocked(drafts, recent)
        }
    }

    private fun saveLocked(drafts: Map<ChatTarget, String>, recent: List<ChatTarget>) {
        val seen = HashSet<ChatTarget>()
        val ordered = ArrayList<Entry>()
        for (target in recent + drafts.keys.sortedBy { key(it) }) {
            if (!seen.add(target)) continue
            val text = drafts[target]?.takeIf { it.isNotEmpty() } ?: continue
            val (kind, environmentId, id) = parts(target)
            ordered += Entry(kind, environmentId, id, text.take(CHARACTER_LIMIT))
            if (ordered.size == CHAT_LIMIT) break
        }
        try {
            if (ordered.isEmpty()) {
                file.delete()
                return
            }
            file.parentFile?.mkdirs()
            val temp = File(file.parentFile, file.name + ".tmp")
            temp.writeText(json.encodeToString(ListSerializer(Entry.serializer()), ordered))
            if (!temp.renameTo(file)) {
                file.delete()
                temp.renameTo(file)
            }
        } catch (_: Exception) {
            // A draft that cannot be written stays in memory until the next save.
        }
    }

    companion object {
        /** Chats kept, newest first; older drafts drop off. */
        const val CHAT_LIMIT = 50

        /** Characters kept per draft. */
        const val CHARACTER_LIMIT = 20_000

        private val json = Json { ignoreUnknownKeys = true }

        private fun parts(target: ChatTarget): Triple<String, String, String> = when (target) {
            is ChatTarget.Aide -> Triple("aide", target.project.environmentId, target.project.projectId)
            is ChatTarget.Project -> Triple("project", target.project.environmentId, target.project.projectId)
            is ChatTarget.Thread -> Triple("thread", target.thread.environmentId, target.thread.threadId)
        }

        private fun key(target: ChatTarget): String = parts(target).toList().joinToString("/")

        private fun target(kind: String, environmentId: String, id: String): ChatTarget? = when (kind) {
            "aide" -> ChatTarget.Aide(ProjectRef(environmentId, id))
            "project" -> ChatTarget.Project(ProjectRef(environmentId, id))
            "thread" -> ChatTarget.Thread(ThreadRef(environmentId, id))
            else -> null
        }
    }
}

/**
 * Every chat's unsent composer, for the app's lifetime, keyed by chat. Leaving a chat, switching
 * to another machine's coordinator or the system ending the app keeps what was written. With a
 * [store], text is saved 300 ms after the last change and at once on [flush]. With a [scope], the
 * file is read and written off the calling thread, one operation at a time and in call order.
 */
class ComposerDrafts(
    private val store: ComposerDraftStore? = null,
    private val scope: CoroutineScope? = null,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val debounceMillis: Long = 300,
) {
    private val mutable = MutableStateFlow<Map<ChatTarget, ChatDraft>>(emptyMap())
    val state: StateFlow<Map<ChatTarget, ChatDraft>> = mutable.asStateFlow()

    /** Chats with text, newest first, as saved. */
    private var recent: List<ChatTarget> = emptyList()

    /** Saving is on only for real machines: sample data never writes the file. */
    private var persisting = false
    private var pendingSave: Job? = null
    private var dirty = false
    private var generation = 0

    /** The saved drafts are being read. Nothing is written until they are merged, or the file would lose them. */
    private var restoring = false

    /** Chats edited while [restoring]: what was typed or cleared there wins over the saved text. */
    private val touched = HashSet<ChatTarget>()

    /** Machines removed while [restoring]: their saved drafts are not brought back. */
    private val forgotten = HashSet<String>()

    /** The store's [ComposerDraftStore.forgets] these drafts were read or typed after; only their saves land. */
    private var forgets = 0

    /** Reads and writes run here in the order they were asked for, so an older save never lands last. */
    private val disk: CoroutineDispatcher = io.limitedParallelism(1)

    operator fun get(target: ChatTarget): ChatDraft = mutable.value[target] ?: ChatDraft()

    /** Changes one chat's draft. A change of text moves the chat to the front and schedules a save. */
    fun update(target: ChatTarget, change: (ChatDraft) -> ChatDraft) {
        var before: String? = null
        var after: String? = null
        synchronized(this) {
            val map = mutable.value
            val old = map[target] ?: ChatDraft()
            val new = change(old)
            if (new == old) return
            mutable.value = if (new.isEmpty) map - target else map + (target to new)
            before = old.text
            after = new.text
        }
        if (before != after) textChanged(target, after.orEmpty())
    }

    /**
     * Moves [from]'s draft to [to], as switching to another machine's coordinator does: the text
     * joins any text already there with a blank line, and the photos follow the ones there.
     */
    fun carry(from: ChatTarget, to: ChatTarget) {
        if (from == to) return
        val source = get(from)
        if (source.text.isEmpty() && source.photos.isEmpty()) return
        update(from) { it.copy(text = "", photos = emptyList()) }
        update(to) { dest ->
            dest.copy(
                text = listOf(dest.text, source.text).filter { it.isNotEmpty() }.joinToString("\n\n"),
                photos = dest.photos + source.photos,
            )
        }
    }

    /**
     * Starts over for new data (sample data on or off): pending text is written first, then
     * memory is cleared. [persist] turns saving on and restores the saved drafts.
     */
    fun reset(persist: Boolean) {
        pendingSave?.cancel()
        if (persisting && dirty) saveSoon()
        synchronized(this) {
            generation++
            mutable.value = emptyMap()
            recent = emptyList()
            persisting = persist && store != null
            restoring = persisting && scope != null
            touched.clear()
            forgotten.clear()
            forgets = store?.forgets?.value ?: 0
        }
        if (persisting) restore()
    }

    /**
     * Forgets every draft, in memory and on disk, also while sample data is shown: signing out or
     * deleting the account must not leave pasted text behind for the next person. Only edit
     * numbers stay, so a chat still open empties its field too.
     */
    fun clearAll() {
        pendingSave?.cancel()
        synchronized(this) {
            generation++
            mutable.value = mutable.value.mapValues { it.value.cleared() }.filterValues { !it.isEmpty }
            recent = emptyList()
            restoring = false
            touched.clear()
            forgotten.clear()
            dirty = false
            forgets = store?.forgets?.value ?: 0
        }
        val store = store ?: return
        val scope = scope ?: return store.save(emptyMap())
        scope.launch(disk + NonCancellable) { store.save(emptyMap()) }
    }

    /** Forgets the drafts of machines removed from this phone and writes the change now. */
    fun removeMachines(ids: Set<String>) {
        if (ids.isEmpty()) return
        synchronized(this) {
            if (restoring) {
                forgotten += ids
                // The file may hold their drafts: write it once the restore is done.
                dirty = true
            }
        }
        for (target in mutable.value.keys.filter { it.environmentId in ids }) update(target) { it.cleared() }
        flush()
    }

    /**
     * Writes pending text now, as the app leaves the foreground. With [paired] (the machines
     * known once their list has loaded; callers pass null while it loads or when it could not be
     * read, [com.specwithcode.sync.AppState.pairedMachineIds]) drafts of other
     * machines are forgotten, all of them when none is left.
     */
    fun flush(paired: Set<String>? = null) {
        if (!persisting) return
        if (paired != null) {
            val unpaired = mutable.value.keys.filter { it.environmentId !in paired }
            for (target in unpaired) update(target) { it.cleared() }
        }
        pendingSave?.cancel()
        if (dirty) saveSoon()
    }

    private fun restore() {
        val store = store ?: return
        val started = generation
        val load: suspend () -> Unit = {
            val saved = withContext(disk) { store.load() }
            val held = synchronized(this) {
                if (started == generation && persisting) {
                    // A sign-out since the reset deleted what was read: nothing comes back.
                    if (store.forgets.value == forgets) {
                        // Words typed or cleared before the file was read win over the saved ones.
                        fun kept(target: ChatTarget) = target !in touched && target.environmentId !in forgotten
                        var map = mutable.value
                        for ((target, text) in saved.drafts) {
                            if (kept(target) && (map[target]?.text ?: "").isEmpty()) map = map + (target to (map[target] ?: ChatDraft()).copy(text = text))
                        }
                        mutable.value = map
                        recent = recent + saved.recent.filter { it !in recent && kept(it) && it in map }
                    }
                    restoring = false
                    touched.clear()
                    forgotten.clear()
                    dirty
                } else {
                    false
                }
            }
            // What changed meanwhile was held back; write it now with the saved drafts.
            if (held) saveSoon()
        }
        val scope = scope
        if (scope == null) runBlocking { load() } else scope.launch { load() }
    }

    private fun textChanged(target: ChatTarget, text: String) {
        if (!persisting) return
        synchronized(this) {
            recent = recent.filter { it != target }
            if (text.isNotEmpty()) recent = listOf(target) + recent
            dirty = true
            if (restoring) touched += target
        }
        pendingSave?.cancel()
        val scope = scope ?: return saveSoon()
        pendingSave = scope.launch {
            delay(debounceMillis)
            saveSoon()
        }
    }

    /**
     * Takes what to save now, then writes it on [disk]: callers include the main thread (leaving a
     * chat, the app stopping), which must not touch the file. Without a scope it writes at once.
     */
    private fun saveSoon() {
        val store = store ?: return
        val (texts, order, after) = synchronized(this) {
            // Writing before the saved drafts are merged would drop them; the restore writes instead.
            if (restoring) return
            dirty = false
            Triple(mutable.value.mapValues { it.value.text }.filterValues { it.isNotEmpty() }, recent, forgets)
        }
        val scope = scope ?: return store.save(texts, order, after)
        // Not cancellable: a save asked for as the app stops must finish even if the scope ends.
        scope.launch(disk + NonCancellable) { store.save(texts, order, after) }
    }
}
