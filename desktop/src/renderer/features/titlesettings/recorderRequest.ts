// "Record from the playing episode" in Show Settings asks the player to open
// its segment recorder (the dialog and the player are separate trees).
import { create } from 'zustand'

export const useRecorderRequest = create<{ token: number; ask: () => void }>(set => ({ token: 0, ask: () => set(s => ({ token: s.token + 1 })) }))
