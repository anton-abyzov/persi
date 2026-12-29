package com.specwithcode.sync

import com.specwithcode.wire.ModelSelection
import com.specwithcode.wire.ServerProviderModel
import com.specwithcode.wire.ServerProviderSummary
import org.junit.Test
import kotlin.test.assertEquals

/** Thread labels as the desktop's `modelLabel` and `shortModelName` (apps/web/src/studio/shellModel.ts) read them. */
class ThreadIdentityTest {
    private fun label(instanceId: String, model: String, vararg providers: ServerProviderSummary): String =
        ThreadIdentity.from(ModelSelection(instanceId, model), providers.toList()).label

    @Test fun harnessByDriverWinsOverARenamedInstance() {
        val max = ServerProviderSummary("claude_max", "claudeAgent", displayName = "Claude Max")
        assertEquals("Claude Code · Opus 5.5", label("claude_max", "claude-opus-5-5", max))
        assertEquals("Muse Code", ThreadIdentity.from(ModelSelection("muse", "wonder"), listOf(ServerProviderSummary("muse", "muse"))).provider)
        // A driver a person may rename keeps the catalog's name.
        val copilot = ServerProviderSummary("work", "githubCopilot", displayName = "Work Copilot")
        assertEquals("Work Copilot", ThreadIdentity.from(ModelSelection("work", "gpt-6"), listOf(copilot)).provider)
    }

    @Test fun aClaudeModelThroughAnotherHarnessKeepsItsMaker() {
        val codex = ServerProviderSummary("codex", "codex")
        assertEquals("Codex · Claude Opus 5.5", label("codex", "claude-opus-5-5", codex))
        // A catalog name is used as given.
        val named = ServerProviderSummary("codex", "codex", models = listOf(ServerProviderModel("claude-opus-5-5", "Opus via Codex")))
        assertEquals("Codex · Opus via Codex", label("codex", "claude-opus-5-5", named))
    }

    @Test fun uncataloguedSlugsDropNoiseAndReadAsPeopleSayThem() {
        assertEquals("Sonnet 4.5", ThreadIdentity.modelName("anthropic/claude-sonnet-4-5-20250929[1m]"))
        assertEquals("Opus 5.5", ThreadIdentity.modelName("claude-opus-5-5-latest"))
        assertEquals("Instant 1", ThreadIdentity.modelName("claude-instant-1"))
        assertEquals("GPT-4o Mini", ThreadIdentity.modelName("gpt-4o-mini"))
        assertEquals("GPT-6.1 Sol", ThreadIdentity.modelName("gpt-6.1-sol"))
        assertEquals("Auto", ThreadIdentity.modelName("AUTO"))
        assertEquals("Unknown model", ThreadIdentity.modelName("  "))
    }
}
