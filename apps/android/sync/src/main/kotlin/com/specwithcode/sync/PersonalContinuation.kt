package com.specwithcode.sync

import com.specwithcode.wire.ServerError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.UUID

// Continue a linked Persi's conversation on another machine (1872), as the iPhone's
// `PersonalContinuation.swift`: the conversation is copied into a new topic on the other seat
// and the original stays where it is.

/** Resolved from the current chat, including the exact coordinator a main chat is showing. */
data class PersonalContinuationRoute(
    val target: ChatTarget,
    val source: ProjectRef,
    val thread: ThreadRef,
    val destination: ProjectRef,
    val linkId: String,
) {
    fun plan(digest: String): PersonalContinuationPlan = PersonalContinuationPlan(
        source.environmentId, source.projectId, thread.threadId, destination.environmentId, destination.projectId, linkId, digest,
    )
}

@Serializable
data class PersonalContinuationPlan(
    val sourceEnvironmentId: String,
    val sourceProjectId: String,
    val threadId: String,
    val targetEnvironmentId: String,
    val targetProjectId: String,
    val linkId: String,
    val digest: String,
) {
    /** SHA-256 of the same UTF-8 JSON array as the servers. Slashes in ids stay unescaped. */
    fun hash(requestId: String? = null): String {
        val parts = listOf(sourceEnvironmentId, sourceProjectId, threadId, targetEnvironmentId, targetProjectId, linkId, digest) + listOfNotNull(requestId)
        // kotlinx.serialization never escapes "/", as the servers' JSON.stringify.
        val json = JsonArray(parts.map(::JsonPrimitive)).toString()
        return MessageDigest.getInstance("SHA-256").digest(json.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    fun expectedThread(requestId: String): ThreadRef = ThreadRef(targetEnvironmentId, "persi-" + hash(requestId))

    companion object {
        /** 64 lowercase hex characters. */
        fun validDigest(value: String): Boolean = value.length == 64 && value.all { it in '0'..'9' || it in 'a'..'f' }
    }
}

@Serializable
data class PersonalContinuationPreview(
    val plan: PersonalContinuationPlan,
    val messageCount: Int,
    val attachmentCount: Int,
    val skippedCount: Int,
) {
    fun validate(route: PersonalContinuationRoute) {
        if (plan != route.plan(plan.digest) || !PersonalContinuationPlan.validDigest(plan.digest) ||
            plan.linkId.isEmpty() || plan.threadId.isEmpty() || minOf(messageCount, attachmentCount, skippedCount) < 0
        ) {
            throw PersonalContinuation.changedConversation()
        }
    }
}

@Serializable
data class PersonalContinuationReceipt(val environmentId: String, val threadId: String, val reused: Boolean = false) {
    val ref: ThreadRef get() = ThreadRef(environmentId, threadId)
}

/**
 * A lost response may outlive the sheet or the app. Keeps only the request id under a hash of
 * the exact snapshot; never the permit or message contents.
 */
class PersonalContinuationRequests(private val preferences: PhonePreferences = MemoryPhonePreferences()) {
    fun begin(plan: PersonalContinuationPlan): String {
        val key = KEY_PREFIX + plan.hash()
        preferences.string(key)?.takeIf { runCatching { UUID.fromString(it) }.isSuccess }?.let { return it }
        val id = UUID.randomUUID().toString().lowercase()
        preferences.setString(key, id)
        return id
    }

    fun finish(plan: PersonalContinuationPlan, requestId: String) {
        val key = KEY_PREFIX + plan.hash()
        if (preferences.string(key) == requestId) preferences.setString(key, null)
    }

    companion object {
        const val KEY_PREFIX = "pendingPersonalContinuation."
    }
}

object PersonalContinuation {
    const val CHANGED = "This conversation or its linked machines changed. Check the machines again."
    const val UPDATE_BOTH = "Update Persi on both machines to continue this conversation."
    const val NOT_VERIFIED = "Could not verify the new topic. Check both machines and try again."
    const val OWNER_ON_BOTH = "Connect as the owner on both machines and try again."
    const val REPLY_RUNNING = "Wait for the current reply to finish and try again."

    fun changedConversation(): SyncError = SyncError.SendBlocked(CHANGED)

    /** The other seats of the linked Persi a chat belongs to, which a conversation can continue on. */
    fun destinations(state: AppState, target: ChatTarget): List<ProjectMember> {
        val source = state.projectOf(target) ?: return emptyList()
        val row = state.project(source) ?: return emptyList()
        if (!row.isLinkedAide || row.archived || row.members.none { it.ref == source && it.isLinked }) return emptyList()
        return row.members.filter { it.ref.environmentId != source.environmentId && it.isLinked }
    }

    /** The route for continuing [target]'s conversation on [destination]; both machines must be online. */
    fun route(state: AppState, target: ChatTarget, destination: ProjectRef, shownThread: ThreadRef?): PersonalContinuationRoute {
        val source = state.projectOf(target)
        val thread = shownThread
        val linkId = source?.let { state.project(it)?.logicalProjectId }
        val peer = destinations(state, target).firstOrNull { it.ref == destination }
        if (source == null || thread == null || thread.environmentId != source.environmentId || linkId == null || peer == null) throw changedConversation()
        for (ref in listOf(source, destination)) {
            val seat = state.machine(ref.environmentId) ?: throw SyncError.UnknownMachine
            if (!seat.status.isOnline || (ref == destination && !peer.machineOnline)) throw SyncError.MachineOffline(seat.displayName)
        }
        return PersonalContinuationRoute(target, source, thread, destination, linkId)
    }
}

/** Reads what continuing [target] on [destination] would copy, checked against the chat as it is now. */
suspend fun AppModel.previewPersonalConversation(target: ChatTarget, destination: ProjectRef): PersonalContinuationPreview {
    val route = PersonalContinuation.route(value, target, destination, engine.shownThread(target))
    val preview = engine.previewPersonalContinuation(route)
    preview.validate(PersonalContinuation.route(value, target, destination, engine.shownThread(target)))
    return preview
}

/**
 * Copies the conversation into a new topic on [destination]. The request id is kept until the
 * machine answers, so a retry after a lost answer returns the same topic.
 */
suspend fun AppModel.continuePersonalConversation(target: ChatTarget, destination: ProjectRef, preview: PersonalContinuationPreview): PersonalContinuationReceipt {
    val route = PersonalContinuation.route(value, target, destination, engine.shownThread(target))
    preview.validate(route)
    val requests = engine.personalContinuationRequests
    val id = requests.begin(preview.plan)
    val expected = preview.plan.expectedThread(id)
    val alreadyKnown = thread(expected) != null
    val result = engine.sendPersonalContinuation(route, preview, id)
    if (result.ref != expected || result.threadId == route.thread.threadId) throw SyncError.SendBlocked(PersonalContinuation.NOT_VERIFIED)
    preview.validate(PersonalContinuation.route(value, target, destination, engine.shownThread(target)))
    requests.finish(preview.plan, id)
    return PersonalContinuationReceipt(result.environmentId, result.threadId, alreadyKnown || result.reused)
}

private val continuationJson = Json { ignoreUnknownKeys = true; explicitNulls = false }

private fun <T> decodeAnswer(serializer: kotlinx.serialization.KSerializer<T>, element: JsonElement): T = try {
    continuationJson.decodeFromJsonElement(serializer, element)
} catch (_: IllegalArgumentException) {
    throw SyncError.UnreadableAnswer
}

/**
 * The merged row can contain cached seats: require two live, reciprocal memberships here. Both
 * servers separately authorize the owner's session.
 */
private fun LiveEngine.validatePersonalRoute(route: PersonalContinuationRoute) {
    if (route.source.environmentId == route.destination.environmentId || route.thread != shownThread(route.target)) throw PersonalContinuation.changedConversation()
    for (ref in listOf(route.source, route.destination)) {
        val entry = machines[ref.environmentId] ?: throw SyncError.UnknownMachine
        if (!entry.online) throw SyncError.MachineOffline(entry.label)
        if (!canOperate(entry)) throw SyncError.SendBlocked(PersonalContinuation.OWNER_ON_BOTH)
        val seat = entry.project(ref.projectId)
        val link = seat?.workspaceSettings?.logicalProject
        if (seat == null || !seat.isPersonal || seat.deletedAt != null || seat.workspaceSettings?.archived != false || link == null || link.id != route.linkId) {
            throw PersonalContinuation.changedConversation()
        }
        for (member in listOf(route.source, route.destination)) {
            val named = link.members.filter { it.environmentId == member.environmentId }
            if (named.size != 1 || named[0].projectId != member.projectId) throw PersonalContinuation.changedConversation()
        }
        if (ref == route.source) {
            val shell = entry.thread(route.thread.threadId)
            when (route.target) {
                is ChatTarget.Thread -> if (shell?.projectId != seat.id) throw PersonalContinuation.changedConversation()
                else -> if (seat.coordinatorThreadId != route.thread.threadId) throw PersonalContinuation.changedConversation()
            }
            if (shell?.deletedAt != null || shell?.archivedAt != null) throw PersonalContinuation.changedConversation()
            if (shell?.activeRunId != null) throw SyncError.SendBlocked(PersonalContinuation.REPLY_RUNNING)
        }
    }
}

private suspend fun LiveEngine.continuationCall(environmentId: String, tag: String, payload: JsonObject): JsonElement = try {
    sessions.awaitSocket(environmentId).call(tag, payload)
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    throw SyncError.wrap(e)
}

internal suspend fun LiveEngine.livePreviewPersonalContinuation(route: PersonalContinuationRoute): PersonalContinuationPreview {
    withContext(engineDispatcher) { validatePersonalRoute(route) }
    val answer = continuationCall(route.source.environmentId, "personalLink.previewContinuation", buildJsonObject {
        put("threadId", route.thread.threadId)
        put("targetEnvironmentId", route.destination.environmentId)
    })
    val preview = decodeAnswer(PersonalContinuationPreview.serializer(), answer)
    preview.validate(route)
    return preview
}

@Serializable
private data class ContinuationPermission(val permit: String)

internal suspend fun LiveEngine.liveSendPersonalContinuation(route: PersonalContinuationRoute, preview: PersonalContinuationPreview, requestId: String): PersonalContinuationReceipt {
    preview.validate(route)
    withContext(engineDispatcher) { validatePersonalRoute(route) }
    val plan = continuationJson.encodeToJsonElement(PersonalContinuationPlan.serializer(), preview.plan)
    val approval = decodeAnswer(
        ContinuationPermission.serializer(),
        continuationCall(route.destination.environmentId, "personalLink.prepareContinuation", buildJsonObject {
            put("plan", plan)
            put("requestId", requestId)
        }),
    )
    if (!PersonalContinuationPlan.validDigest(approval.permit)) throw SyncError.UnreadableAnswer
    withContext(engineDispatcher) { validatePersonalRoute(route) }
    currentCoroutineContext().ensureActive()
    val answer = try {
        sessions.awaitSocket(route.source.environmentId).call("personalLink.sendContinuation", buildJsonObject {
            put("plan", plan)
            put("requestId", requestId)
            put("permit", approval.permit)
        })
    } catch (e: CancellationException) {
        throw e
    } catch (e: ServerError) {
        // Only a definitive send receipt for a removed topic retires a failed attempt. Preview
        // and prepare errors and uncertain sends keep its id.
        val code = (e.raw as? JsonObject)?.get("code") as? JsonPrimitive
        if (e.kind == ServerError.Kind.Other("PersonalLinkError") && code?.isString == true && code.content == "not_found") {
            personalContinuationRequests.finish(preview.plan, requestId)
        }
        throw SyncError.wrap(e)
    } catch (e: Exception) {
        throw SyncError.wrap(e)
    }
    val result = decodeAnswer(PersonalContinuationReceipt.serializer(), answer)
    if (result.ref != preview.plan.expectedThread(requestId)) throw SyncError.UnreadableAnswer
    return result
}

/**
 * A draft carried to the new topic. Drafts stay on the phone until Send; a copy gets new photo
 * ids so a copied photo never refers to a previous upload.
 */
class PersonalConversationDraft(val text: String, val photos: List<OutgoingImage>, preparingPhotos: Boolean) {
    init {
        if (preparingPhotos) throw SyncError.SendBlocked("Wait for your photos to finish preparing, then try again.")
        if (PersonalDraftReferences.containsLocalReference(text)) {
            throw SyncError.SendBlocked("Your draft points to a local file. Remove the path or attach the photo, then try again.")
        }
        if (photos.any { it.data.isEmpty() || it.data.size > PhotoLimits.MAXIMUM_BYTES } || photos.sumOf { it.data.size.toLong() } > PhotoLimits.MAXIMUM_TOTAL_BYTES) {
            throw SyncError.SendBlocked("A draft photo is missing or too large. Remove it or choose a smaller photo and try again.")
        }
    }

    val isEmpty: Boolean get() = text.isEmpty() && photos.isEmpty()

    private fun sameAs(other: PersonalConversationDraft): Boolean =
        text == other.text && photos.size == other.photos.size && photos.zip(other.photos).all { (a, b) -> a.id == b.id && a.data.contentEquals(b.data) }

    /** The draft for the new topic, only while neither draft changed since the sheet opened. */
    fun copyIfUnchanged(current: PersonalConversationDraft, destination: PersonalConversationDraft): PersonalConversationDraft {
        if (!sameAs(current) || !destination.isEmpty) {
            throw SyncError.SendBlocked("The new topic is ready. A draft changed, so both drafts stayed where they were.")
        }
        return PersonalConversationDraft(text, photos.map { OutgoingImage(UUID.randomUUID().toString(), it.name, it.data, it.preview) }, preparingPhotos = false)
    }
}

/**
 * Whether a draft points at a file on this phone or a machine, which the other machine could
 * not open. Checks the written text, link and image targets, HTML attributes and code spans;
 * never opens a URL or reads a file. The iPhone parses Markdown for its runs; this reads the
 * same targets with patterns.
 */
internal object PersonalDraftReferences {
    private val localPath = Regex("""(?i)(?:^|[\s(\[{"'`<>=:«“‘*_~|@])(?:[a-z]:[\\/]|\\\\|(?:~|\.{1,2})[\\/]|[\\/](?![\\/])[^\s`/\\<>]*(?:[\\/]|\.[\w-])|[\p{L}\p{M}\p{N}._%+-]+[\\/][^\s(\["'`<>=:«“‘*|@]*\.[a-z])""")
    private val localScheme = Regex("""(?i)\b(?:file|filesystem|blob|sandbox|attachments?|assets?|media-file|(?:studio|swc|persi|specwithcode|local|app)(?:-[\w-]+)?):(?=\S)""")
    private val loopback = Regex("""(?i)(?:^|[\s(<"'`])(?:https?:)?//(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])(?=[:/?#\s)]|$)""")
    private val remote = Regex("""(?i)(?:https?://|(?<![:/])//[\w-]+\.[\w-]+|(?:^|\s)(?:[\w-]+\.)+(?:com|org|net|io|dev|ai|app|co|sh|so|gg|me|xyz|tech|cloud|site|page|run|ly)/)[^\s<>"'`()]*""")
    private val remoteAnchored = Regex("""(?i)^(?:https?://|//[\w-]+\.[\w-]+|(?:[\w-]+\.)+(?:com|org|net|io|dev|ai|app|co|sh|so|gg|me|xyz|tech|cloud|site|page|run|ly)/)""")
    private val fileNameInCode = Regex("""(?im)^\s*(?:/README\b|(?:GNUmakefile|Makefile|Dockerfile|README|LICENSE|NOTICE|CHANGELOG|CODEOWNERS)\b|[^\s/\\]+\.(?:mdx?|txt|pdf|html?|csv|log|png|jpe?g|gif|webp|svg|ico|mp4|mov|webm|mp3|wav|m4a|zip|docx|xlsx|pptx)(?:$|[:#?\s]))""")
    private val unsafeTarget = Regex("""(?i)(?:\]\s*+\(\s*+<?+|\]:\s*+<?+|(?:^|[\s/"'])(?:href|(?:data-local-)?src|poster|datalocalsrc|xlink:href)\s*+=\s*+["']?+)(?!(?:https?://[^\s/\\<>]|//[\w-]+\.[\w-]+|mailto:|tel:|#))|(?:^|[\s/])srcset\s*=|:codex-(?:file-citation|artifact-template)\b""")
    private val nameSuffix = Regex("""(?:\.[\w-]+|:\d+(?::\d+)?)$""")
    private val fenced = Regex("```[^\\n]*\\n([\\s\\S]*?)(?:```|$)")
    private val inlineCode = Regex("`([^`\\n]+)`")
    private val emphasis = Regex("""[*_~]{1,3}""")
    private val protectedUrl = Regex("""(?i)((?:https?:)?//[\w.%:\[\]-]+[/?#])[^\s<>"'`()]*""")
    private val percent = Regex("%([0-7][0-9a-fA-F])")
    private val numeric = Regex("(?i)&#(x[\\da-f]{1,6}|\\d{1,7});")
    private val named = Regex("(?i)&([a-z]{2,8});")
    private val escaped = Regex("""\\([/.:])""")
    private val invisible = Regex("[\u200B\u2060\uFEFF\u00AD]")
    private val entities = mapOf("sol" to "/", "bsol" to "\\", "colon" to ":", "period" to ".", "percnt" to "%", "amp" to "&")

    private fun containsPath(text: String): Boolean {
        if (loopback.containsMatchIn(text)) return true
        // A path or an encoded query inside an external URL stays remote.
        val prose = remote.replace(text, " ")
        return localPath.containsMatchIn(prose) || localScheme.containsMatchIn(prose)
    }

    private fun codeHasPath(text: String): Boolean {
        if (fileNameInCode.containsMatchIn(text)) return true
        // The desktop file resolver reads a leading backslash as a root and strips search and
        // fragment suffixes before considering the file name.
        val candidate = text.trim()
        if (remoteAnchored.containsMatchIn(candidate)) return false
        val path = candidate.takeWhile { it != '#' && it != '?' }.replace('\\', '/')
        if (!path.contains('/')) return false
        val name = path.split('/').lastOrNull { it.isNotEmpty() } ?: return path.endsWith("/")
        if (path.endsWith("/") || (path.startsWith("/") && path.drop(1).contains('/'))) return true
        return fileNameInCode.containsMatchIn(name) || nameSuffix.containsMatchIn(name)
    }

    private fun markdownHasLocalTarget(text: String): Boolean {
        if (unsafeTarget.containsMatchIn(text)) return true
        // What Markdown would show: formatting marks gone can join a path back together.
        if (containsPath(emphasis.replace(text, ""))) return true
        val code = fenced.findAll(text).map { it.groupValues[1] } + inlineCode.findAll(text).map { it.groupValues[1] }
        return code.any(::codeHasPath)
    }

    private fun decoded(text: String): String {
        // Decode ASCII syntax independently, even next to a stray percent sign. Keep encoded
        // spaces in remote paths out of the next pass; the authority stays, so encoded
        // loopback hosts fail.
        val kept = protectedUrl.replace(text, "$1")
        val syntax = numeric.replace(percent.replace(kept) { it.groupValues[1].toInt(16).toChar().toString() }) { match ->
            val digits = match.groupValues[1]
            val hex = digits.startsWith("x", ignoreCase = true)
            val value = (if (hex) digits.drop(1).toIntOrNull(16) else digits.toIntOrNull())
            if (value != null && Character.isValidCodePoint(value)) String(Character.toChars(value)) else match.value
        }
        val named = named.replace(syntax) { entities[it.groupValues[1].lowercase()] ?: it.value }
        return invisible.replace(escaped.replace(named, "$1"), "")
    }

    fun containsLocalReference(text: String): Boolean {
        if (text.isEmpty()) return false
        var candidate = text
        repeat(4) {
            if (containsPath(candidate) || markdownHasLocalTarget(candidate)) return true
            val next = decoded(candidate)
            if (next == candidate) return false
            candidate = next
        }
        return true
    }
}
