package com.vela.app.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class BackGateTest {
    /** A clock the test moves by hand. */
    private class Clock {
        var now = 0L
        val tasks = mutableListOf<Pair<Long, () -> Unit>>()
        fun schedule(ms: Long, task: () -> Unit): () -> Unit {
            val entry = (now + ms) to task
            tasks += entry
            return { tasks.remove(entry) }
        }
        fun advance(ms: Long) {
            now += ms
            tasks.filter { it.first <= now }.forEach { tasks.remove(it); it.second() }
        }
    }

    private val clock = Clock()
    private var exits = 0
    private val gate = BackGate(300, clock::schedule) { exits++ }

    @Test fun handledStaysInTheApp() {
        val seq = gate.press()
        gate.answer(seq, true)
        clock.advance(1000)
        assertEquals(0, exits)
        assertEquals(0, clock.tasks.size)
    }

    @Test fun notHandledLeavesAtOnce() {
        gate.answer(gate.press(), false)
        assertEquals(1, exits)
        clock.advance(1000)
        assertEquals(1, exits)
    }

    @Test fun noAnswerLeavesAfterTheTimeout() {
        gate.press()
        clock.advance(299)
        assertEquals(0, exits)
        clock.advance(1)
        assertEquals(1, exits)
    }

    @Test fun lateAndRepeatedAnswersAreIgnored() {
        val seq = gate.press()
        clock.advance(300)
        assertEquals(1, exits)
        gate.answer(seq, false)
        gate.answer(seq, true)
        assertEquals(1, exits)
        val next = gate.press()
        gate.answer(next, false)
        gate.answer(next, false)
        assertEquals(2, exits)
    }

    @Test fun quickPressesAreAnsweredSeparately() {
        val a = gate.press()
        val b = gate.press()
        assertNotEquals(a, b)
        gate.answer(a, true)
        gate.answer(b, false)
        assertEquals(1, exits)
        gate.answer(99, false)
        assertEquals(1, exits)
    }
}
