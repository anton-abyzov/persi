package com.specwithcode.sync

import com.specwithcode.transport.InMemoryCredentialStore
import com.specwithcode.transport.MachineRecord
import com.specwithcode.transport.MachineRegistry
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class FleetPublicationTest {
    @Test fun connectionBurstsShareOneDeadlineAndDirectActionsFlushIt() = runTest {
        val dir = Files.createTempDirectory("fleet-publication").toFile()
        val registry = MachineRegistry(dir.resolve("machines.json"))
        val engine = LiveEngine(registry, InMemoryCredentialStore(), "Phone", engineDispatcher = StandardTestDispatcher(testScheduler))
        try {
            registry.all()
            val model = AppModel(engine)
            runCurrent()
            // Each new collector observes its connection's initial status. No network is needed.
            repeat(18) { engine.addMachine(MachineRecord("env-$it", "Host $it", emptyList(), enabled = false)) }
            runCurrent()
            advanceTimeBy(49)
            engine.addMachine(MachineRecord("last", "Last", emptyList(), enabled = false))
            runCurrent()
            assertTrue(model.machines.isEmpty())
            advanceTimeBy(1)
            runCurrent()
            assertEquals(19, model.machines.size)

            engine.addMachine(MachineRecord("new", "New", emptyList(), enabled = false))
            runCurrent()
            engine.publishNow()
            assertEquals(20, model.machines.size)
            // A cancelled timer must not leak a later, unpublished edit.
            val entry = engine.machines.getValue("new")
            entry.record = entry.record.copy(label = "Pending")
            advanceTimeBy(51)
            runCurrent()
            assertEquals("New", model.machines.single { it.id == "new" }.label)
        } finally {
            engine.shutdown()
            dir.deleteRecursively()
        }
    }
}
