package com.vela.app.system

/**
 * Asks the page whether it used a back press, and leaves the app when it didn't.
 *
 * Back closes the page's top layer first (dialog, menu, sheet, the player into the mini player), then goes back a page,
 * then goes Home, and only at Home with nothing open does Android get it (PLAN-android.md, "Back"). Only the page knows
 * which of those applies, so each press gets a number, the page answers it with `backHandled`, and no answer within
 * [timeoutMs] counts as "not handled": a hung or half-loaded page must never trap the viewer in the app.
 *
 * Not thread-safe: the plugin calls it on the main thread only.
 */
class BackGate(
    private val timeoutMs: Long,
    /** Runs the task after the delay and returns a function that cancels it. */
    private val schedule: (delayMs: Long, task: () -> Unit) -> () -> Unit,
    /** Hands the press to Android (moves the task to the back, as Android does at an app's root). */
    private val exit: () -> Unit,
) {
    private var next = 0
    private val waiting = HashMap<Int, () -> Unit>()

    /** A back press the page has to answer. Returns the number the page answers with. */
    fun press(): Int {
        val seq = ++next
        waiting[seq] = schedule(timeoutMs) { settle(seq, false) }
        return seq
    }

    /** The page's answer. A late or repeated answer is ignored: by then the press has been settled. */
    fun answer(seq: Int, handled: Boolean) = settle(seq, handled)

    private fun settle(seq: Int, handled: Boolean) {
        val cancel = waiting.remove(seq) ?: return
        cancel()
        if (!handled) exit()
    }
}
