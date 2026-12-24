package com.specwithcode.sync

import com.specwithcode.wire.ModelSelection
import com.specwithcode.wire.ServerProviderSummary
import java.net.URI
import java.time.Instant

/** Where a thread lives and runs, by machine nickname. */
data class ThreadPlacement(
    /** The machine the thread lives on. */
    val owner: String,
    /** The machine it runs on, when that is another machine. */
    val runsOn: String? = null,
    /** Set when the machine that answers for the thread is unreachable: its state is unknown. */
    val unknown: Unknown? = null,
    /** The colour of the machine it lives on. */
    val ownerColor: com.specwithcode.wire.MachineColor? = null,
    /** The colour of the machine it runs on, when that is another machine. */
    val runsOnColor: com.specwithcode.wire.MachineColor? = null,
) {
    data class Unknown(
        /** The unreachable machine. */
        val machine: String,
        /** When the phone last had it connected; null when it never did. */
        val lastSeenAt: Instant?,
    )

    /** "M4", or "M4 → Minis" when it lives on M4 and runs on Minis. */
    val label: String get() = runsOn?.let { "$owner → $it" } ?: owner
}

/**
 * Saved provider and model identity, enriched by that machine's catalog when available.
 * Unknown or custom ids stay visible; display names never decide a brand.
 */
data class ThreadIdentity(
    val provider: String,
    val model: String,
    val providerBrand: String? = null,
    val modelBrand: String? = null,
) {
    val label: String get() = "$provider · $model"

    /**
     * The agent's short name for sentences such as "Claude wants to use Notes": the provider
     * without a trailing "Code" or "CLI". Null when the provider is unknown.
     */
    val agentName: String?
        get() {
            var name = provider.trim()
            if (name.isEmpty() || name == Unknown.provider) return null
            for (suffix in listOf(" Code", " CLI")) {
                if (name.endsWith(suffix) && name.length > suffix.length) name = name.dropLast(suffix.length)
            }
            return name
        }

    companion object {
        val Unknown = ThreadIdentity(provider = "Unknown provider", model = "Unknown model")

        /**
         * The harness that runs a thread, by its driver, as the desktop's `modelLabel` names it:
         * "Claude" alone reads as the model's maker, and a second Claude Code instance someone
         * named "Claude Max" is still Claude Code in a row. Both Grok Build connections read plain
         * "Grok Build": the server's "Grok Build (Cursor account)" and an older "Cursor" belong to pickers.
         */
        private val harnessNames = mapOf(
            "claudeAgent" to "Claude Code", "codex" to "Codex", "cursor" to "Grok Build", "grok" to "Grok Build", "muse" to "Muse Code",
            "pi" to "Pi", "opencode" to "OpenCode", "antigravity" to "Antigravity",
        )

        /** Names for drivers a person may rename, used only when the catalog gives no name. */
        private val otherNames = mapOf("githubCopilot" to "GitHub Copilot", "copilot" to "GitHub Copilot", "gemini" to "Gemini CLI")

        private val claudeSlug = Regex("^\\s*claude[-_ ]", RegexOption.IGNORE_CASE)

        fun from(selection: ModelSelection, providers: List<ServerProviderSummary>): ThreadIdentity {
            val catalog = providers.firstOrNull { it.instanceId == selection.instanceId }
            val id = catalog?.driver ?: selection.instanceId
            val brand = if (id == "acpRegistry") {
                registryBrand(catalog?.iconUrl) ?: localAcpBrand(selection.instanceId)
            } else {
                providerBrand(id)
            }
            val provider = harnessNames[id] ?: catalog?.displayName?.trim()?.ifEmpty { null } ?: otherNames[id] ?: selection.instanceId
            val catalogued = catalog?.models?.firstOrNull { it.slug == selection.model || (it.aliases ?: emptyList()).contains(selection.model) }?.name
            var named = catalogued ?: modelName(selection.model)
            // A short name drops "Claude"; through another harness the maker is the point.
            if (catalogued == null && !ModelChoice.maker(provider).equals("Claude", ignoreCase = true) &&
                claudeSlug.containsMatchIn(selection.model) && !named.lowercase().startsWith("claude")
            ) {
                named = "Claude $named"
            }
            // "Claude Code · Claude Opus 5.5" says Claude twice; a model named like its harness reads "Default".
            return ThreadIdentity(provider, ModelChoice.withoutMaker(named, provider), brand, modelBrand(selection.model))
        }

        internal fun registryBrand(icon: String?): String? {
            if (icon == null) return null
            val url = try {
                URI(icon)
            } catch (_: Exception) {
                return null
            }
            val path = url.path ?: return null
            val prefix = "/registry/v1/latest/"
            if (url.scheme != "https" || url.host != "cdn.agentclientprotocol.com" || url.userInfo != null || url.port != -1) return null
            if (!path.startsWith(prefix) || !path.endsWith(".svg")) return null
            val agent = path.removePrefix(prefix).dropLast(4)
            if (agent == "github-copilot" || agent == "github-copilot-cli") return "copilot"
            if (agent == "droid" || agent == "factory-droid") return "factory"
            val brands = listOf(
                "claude" to "claude", "codex" to "openai", "openai" to "openai", "gemini" to "gemini", "grok" to "grok",
                "cursor" to "cursor", "qwen" to "qwen", "kimi" to "kimi", "mistral" to "mistral", "kiro" to "kiro", "deepseek" to "deepseek",
            )
            for ((start, brand) in brands) {
                if (agent == start || agent.startsWith("$start-")) return brand
            }
            return agent.takeIf { it in setOf("opencode", "goose", "cline", "auggie", "amp", "junie") }
        }

        /** A local DeepSeek Harness instance has no icon URL; its instance id is all that names it. */
        internal fun localAcpBrand(instanceId: String): String? =
            if (instanceId.lowercase().startsWith("acpregistry_deepseek")) "deepseek" else null

        fun providerBrand(id: String): String? = when (val lower = id.lowercase()) {
            "claudeagent", "claude", "claude-code", "acpregistry_claude-acp" -> "claude"
            "codex", "openai" -> "openai"
            "githubcopilot", "githubcopilotacp", "copilot", "acpregistry_github-copilot" -> "copilot"
            "gemini", "acpregistry_gemini" -> "gemini"
            // Cursor became Grok Build, which the vendor draws with the Grok mark.
            "grok", "acpregistry_grok", "cursor" -> "grok"
            "opencode", "acpregistry_opencode" -> "opencode"
            "pi" -> "pi"
            "muse" -> "meta"
            "antigravity", "ollama" -> lower
            else -> null
        }

        fun modelBrand(slug: String): String? {
            val value = slug.lowercase().split('/').last()
            return when {
                value.startsWith("claude") || value.startsWith("opus") || value.startsWith("sonnet") || value.startsWith("haiku") || value.startsWith("fable") -> "claude"
                value.startsWith("gpt-") || value.startsWith("o3") || value.startsWith("o4") -> "openai"
                value.startsWith("gemini") -> "gemini"
                value.startsWith("grok") -> "grok"
                else -> null
            }
        }

        /**
         * A model the machine's catalog does not list, as the desktop's `shortModelName` reads it:
         * `claude-opus-5-5[1m]` is "Opus 5.5", `claude-sonnet-4-5-20250929` is "Sonnet 4.5",
         * `gpt-6.1-sol` is "GPT-6.1 Sol". Only the Claude and GPT families are read this way; a
         * custom model keeps its exact identifier.
         */
        internal fun modelName(slug: String): String {
            val trimmed = slug.trim()
            if (trimmed.isEmpty()) return "Unknown model"
            if (trimmed.lowercase() == "auto") return "Auto"
            // A context-window suffix, a host prefix and a date are noise in a list row.
            var cleaned = trimmed
            for (noise in modelNoise) cleaned = noise.replaceFirst(cleaned, "")
            val parts = mutableListOf<String>()
            for (part in cleaned.split('-', '_', ' ').filter { it.isNotEmpty() }) {
                // Adjacent bare numbers are one version: 5-5 reads 5.5.
                val last = parts.lastOrNull()
                if (last != null && part.isDigits() && last.isDigits()) parts[parts.size - 1] = "$last.$part" else parts += part
            }
            val head = parts.firstOrNull()?.lowercase()
            if (head == null || parts.size < 2) return slug
            val rest = parts.drop(1)
            if (head == "claude") {
                val family = rest.firstOrNull { it.lowercase() in claudeFamilies } ?: return rest.joinToString(" ") { titleWord(it) }
                val version = rest.firstOrNull { versionPart.matches(it) }
                return listOfNotNull(titleWord(family), version).joinToString(" ")
            }
            if (head == "gpt" && rest[0].firstOrNull()?.isDigit() == true) {
                return (listOf("GPT-" + rest[0]) + rest.drop(1).map { titleWord(it) }).joinToString(" ")
            }
            return slug
        }

        private val modelNoise = listOf(
            Regex("\\[[^\\]]*\\]$"),
            Regex("^[a-z0-9.-]+/", RegexOption.IGNORE_CASE),
            Regex("-(20\\d{6}|latest|preview)$", RegexOption.IGNORE_CASE),
        )
        private val claudeFamilies = setOf("opus", "sonnet", "haiku", "fable")
        private val versionPart = Regex("^\\d+(\\.\\d+)?$")

        private fun String.isDigits(): Boolean = isNotEmpty() && all { it in '0'..'9' }

        private fun titleWord(word: String): String =
            if (word.lowercase() in setOf("gpt", "xl", "ai", "oss")) word.uppercase() else word.replaceFirstChar { it.uppercase() }
    }
}
