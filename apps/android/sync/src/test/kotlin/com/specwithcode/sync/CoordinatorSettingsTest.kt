package com.specwithcode.sync

import com.specwithcode.wire.ModelOption
import com.specwithcode.wire.ModelSelection
import com.specwithcode.wire.ProviderOptionDescriptor
import com.specwithcode.wire.ServerProviderModel
import com.specwithcode.wire.ServerProviderSummary
import com.specwithcode.wire.WireJson
import kotlinx.serialization.builtins.ListSerializer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The coordinator's model sheet: displayed defaults, edits that keep raw options, and reloads. */
class CoordinatorSettingsTest {
    private val choice = ModelChoice(
        instanceId = "a", provider = "One", slug = "test", name = "Test",
        descriptors = listOf(
            ProviderOptionDescriptor(
                id = "reasoning_effort", label = "Reasoning",
                kind = ProviderOptionDescriptor.Kind.Select(listOf(
                    ProviderOptionDescriptor.Choice("medium", "Medium"),
                    ProviderOptionDescriptor.Choice("high", "High"),
                    ProviderOptionDescriptor.Choice("xhigh", "Extra High"),
                )),
                currentValue = ModelOption.Value.Text("xhigh"),
            ),
            ProviderOptionDescriptor(id = "thinking", label = "Thinking", kind = ProviderOptionDescriptor.Kind.Toggle),
            ProviderOptionDescriptor(id = "fastMode", label = "Fast", kind = ProviderOptionDescriptor.Kind.Toggle),
        ),
    )

    private fun draft(first: ModelChoice = choice) = ProjectSettingsDraft(
        title = "Test", goal = "", instructions = "", paused = false, archived = false, coordinatorModel = null, revision = 4,
        coordinatorChoices = listOf(first, ModelChoice(instanceId = "b", provider = "Two", slug = "test", name = "Test")),
        inheritedCoordinatorSelection = first.selection,
    )

    private fun ProjectSettingsDraft.effort(): ModelTraits.Control.Kind.Select =
        assertNotNull(coordinatorControls.first().kind as? ModelTraits.Control.Kind.Select)

    @Test
    fun defaultsAreForDisplayUntilAnEdit() {
        var settings = draft()
        assertEquals("a", settings.selectedChoice?.instanceId)
        // Effort is capped at high and reads medium until one is chosen; a thinking switch reads on.
        assertEquals("medium", settings.effort().current)
        assertEquals(listOf("medium", "high"), settings.effort().choices.map { it.id })
        assertEquals(ModelTraits.Control.Kind.Toggle(true), settings.coordinatorControls.last { it.id == "thinking" }.kind)
        assertNull(settings.pickedCoordinatorSelection)
        settings = settings.setCoordinatorOption("reasoning_effort", ModelOption.Value.Text("high"))
        settings = settings.setCoordinatorOption("fastMode", ModelOption.Value.Flag(true))
        assertEquals(ModelOption.Value.Text("high"), settings.pickedCoordinatorSelection?.option("reasoning_effort"))
        assertEquals(ModelOption.Value.Flag(true), settings.pickedCoordinatorSelection?.option("fastMode"))
        // The displayed default is not written.
        assertNull(settings.pickedCoordinatorSelection?.option("thinking"))
        settings = settings.pickCoordinatorModel(settings.coordinatorChoices[1])
        assertEquals("b", settings.pickedCoordinatorSelection?.instanceId)
        assertNull(settings.pickedCoordinatorSelection?.options)
        settings = settings.pickCoordinatorModel(settings.coordinatorChoices[0])
        assertNull(settings.pickedCoordinatorSelection)
    }

    @Test
    fun compactControlsPutEffortFirstWithoutDroppingProviderOptions() {
        val reversed = choice.copy(descriptors = choice.descriptors.reversed())
        var settings = draft(reversed)
        val (primary, additional) = settings.coordinatorControlGroups
        assertEquals(listOf("reasoning_effort"), primary.map { it.id })
        assertEquals(settings.coordinatorControls.filter { it.id != "reasoning_effort" }, additional)
        settings = draft(reversed.copy(descriptors = reversed.descriptors.dropLast(1)))
        assertEquals(settings.coordinatorControls, settings.coordinatorControlGroups.first)
        assertTrue(settings.coordinatorControlGroups.second.isEmpty())
        settings = settings.pickCoordinatorModel(settings.coordinatorChoices[1])
        assertTrue(settings.coordinatorControlGroups.first.isEmpty() && settings.coordinatorControlGroups.second.isEmpty())
    }

    @Test
    fun changingAnotherSettingKeepsTheRawEffort() {
        var settings = draft().copy(savedCoordinatorSelection = ModelSelection("a", "test", listOf(ModelOption("reasoning_effort", ModelOption.Value.Text("xhigh")))))
        assertEquals("high", settings.effort().current)
        settings = settings.setCoordinatorOption("thinking", ModelOption.Value.Flag(false))
        assertEquals(ModelOption.Value.Text("xhigh"), settings.pickedCoordinatorSelection?.option("reasoning_effort"))
        assertEquals(ModelOption.Value.Flag(false), settings.pickedCoordinatorSelection?.option("thinking"))
    }

    @Test
    fun reloadKeepsAnEditOnTheNewRevisionUnlessItAlreadyLanded() {
        val edit = assertNotNull(draft().setCoordinatorOption("reasoning_effort", ModelOption.Value.Text("high")).pickedCoordinatorSelection)
        var latest = draft().let { it.copy(revision = 6, goal = "Someone else's goal", savedCoordinatorSelection = it.coordinatorChoices[1].selection) }
        latest = latest.restoreCoordinatorEdit(edit)
        assertEquals("a", latest.selectedChoice?.instanceId)
        assertEquals(ModelOption.Value.Text("high"), latest.pickedCoordinatorSelection?.option("reasoning_effort"))
        assertEquals(6, latest.revision)
        assertEquals("Someone else's goal", latest.goal)
        latest = latest.copy(savedCoordinatorSelection = edit).restoreCoordinatorEdit(edit)
        assertNull(latest.pickedCoordinatorSelection)
    }

    @Test
    fun anEditThatLandedClearsTheEarlierPickToo() {
        val saved = ModelSelection("a", "test", listOf(ModelOption("reasoning_effort", ModelOption.Value.Text("high"))))
        var settings = draft().copy(savedCoordinatorSelection = saved).pickCoordinatorModel(draft().coordinatorChoices[1])
        assertEquals("b", settings.pickedCoordinator?.instanceId)
        // A reload finds the saved selection was the edit after all.
        settings = settings.restoreCoordinatorEdit(saved)
        assertNull(settings.pickedCoordinatorSelection)
        assertNull(settings.pickedCoordinator)
        assertEquals("a", settings.selectedCoordinator?.instanceId)
    }

    @Test
    fun keepLegacyModelsButExcludeUnreadyProvidersAndModelsWithoutTools() {
        val json = """[{"slug":"new","name":"New","toolCalls":true},{"slug":"old","name":"Old"},{"slug":"chat","name":"Chat","toolCalls":false}]"""
        val models = WireJson.decodeFromString(ListSerializer(ServerProviderModel.serializer()), json)
        val ready = ServerProviderSummary(instanceId = "a", driver = "codex", models = models)
        val disabled = ServerProviderSummary(instanceId = "b", driver = "codex", enabled = false, models = models)
        assertEquals(listOf("a/new", "a/old"), ModelChoice.coordinators(listOf(ready, disabled)).map { it.id }.sorted())
    }
}
