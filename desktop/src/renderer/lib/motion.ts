/** Scroll animation for `scrollTo` / `scrollBy`: none while Reduce animations is on (CSS can't switch off an explicit "smooth"). */
export const scrollBehavior = (): ScrollBehavior => (document.body.classList.contains('no-motion') ? 'auto' : 'smooth')
