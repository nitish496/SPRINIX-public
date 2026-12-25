import { useEffect, useState, type RefObject } from 'react'

export function useScenePresence(ref: RefObject<HTMLElement | null>) {
  const [near, setNear] = useState(false)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const scene = ref.current
    if (!scene) return
    if (!('IntersectionObserver' in window)) {
      setNear(true)
      setReady(true)
      return
    }

    const observer = new IntersectionObserver(([entry]) => {
      setNear(entry.isIntersecting)
      if (entry.isIntersecting) setReady(true)
    }, { rootMargin: '160px 0px' })
    observer.observe(scene)
    return () => observer.disconnect()
  }, [ref])

  return { near, ready }
}
