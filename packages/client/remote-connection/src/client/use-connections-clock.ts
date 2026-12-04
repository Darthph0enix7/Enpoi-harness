/** A one-second clock for countdowns, mounted only while something is ticking. */
import { useEffect, useState } from 'react'

/**
 * Re-read the wall clock while `active`; a closed surface stops its interval.
 * @param active - whether a countdown is visible.
 * @param intervalMs - tick period in milliseconds (default one second).
 * @returns the latest epoch milliseconds.
 */
export function useConnectionsClock(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, intervalMs)
    return () => { clearInterval(timer) }
  }, [active, intervalMs])
  return now
}
