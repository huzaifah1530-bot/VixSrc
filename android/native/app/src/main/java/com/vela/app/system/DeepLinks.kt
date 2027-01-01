package com.vela.app.system

/**
 * The `vela://` and `vixscr://` links the app opens, read exactly as desktop/src/main/index.ts reads its launch
 * arguments: `extractId` for a title and `extractParty` for a watch party. `vixscr://` is kept so old links still open,
 * but only for titles, as on desktop; party invites have only ever been `vela://`.
 */
sealed class DeepLink {
    /** `vela://<id>`, `vela://open/<id>` (and the same with `vixscr://`): open a TMDB title. */
    data class Title(val id: String) : DeepLink()

    /** `vela://party/<room>#<key>` from a browser invite page; the whole link goes to the page's `joinParty`. */
    data class Party(val link: String) : DeepLink()
}

object DeepLinks {
    // Copied from desktop's extractId. Not anchored at the end: `vela://123abc` opens 123, as it does there.
    private val TITLE = Regex("^(?:vela|vixscr)://(?:open/)?(\\d+)", RegexOption.IGNORE_CASE)

    // Copied from desktop's extractParty: an 8 to 32 character room and a 43 character key (32 bytes in base64url).
    private val PARTY = Regex("^vela://party/[A-Za-z0-9_-]{8,32}#[A-Za-z0-9_-]{43}$", RegexOption.IGNORE_CASE)

    /** The link an intent carried, or null for anything Vela doesn't open (desktop ignores those too). */
    fun parse(link: String?): DeepLink? {
        if (link == null) return null
        TITLE.find(link)?.let { return DeepLink.Title(it.groupValues[1]) }
        if (PARTY.matches(link)) return DeepLink.Party(link)
        return null
    }
}
