import { useEffect, useState } from 'react'

// Every sound is synthesized here, so there are no audio files to load or license.
const scale = [392, 440, 523.25, 587.33, 659.25, 783.99, 880, 1046.5]
const sections: [string, number[]][] = [
  ['.product-hero', [261.63, 392, 523.25]],
  ['.workflow-build', [293.66, 440, 587.33, 739.99]],
  ['#report-preview', [349.23, 523.25, 698.46, 880, 1046.5]],
]

export default function SoundToggle() {
  const [on, setOn] = useState(false)
  const [audio, setAudio] = useState<AudioContext | null>(null)

  useEffect(() => {
    if (!on || !audio) return
    function note(pitch: number, delay = 0, length = .35, volume = .06, type: OscillatorType = 'sine', slide = pitch) {
      const at = audio!.currentTime + delay, tone = audio!.createOscillator(), gain = audio!.createGain()
      tone.type = type
      tone.frequency.setValueAtTime(pitch, at)
      tone.frequency.exponentialRampToValueAtTime(slide, at + length)
      gain.gain.setValueAtTime(.0001, at)
      gain.gain.exponentialRampToValueAtTime(volume, at + .015)
      gain.gain.exponentialRampToValueAtTime(.0001, at + length)
      tone.connect(gain).connect(audio!.destination)
      tone.start(at)
      tone.stop(at + length + .02)
    }
    const chord = (pitches: number[]) => pitches.forEach((pitch, index) => note(pitch, index * .09, .9, .045, 'triangle'))
    chord(sections[0][1])

    let last: Element | null = null
    function over(event: Event) {
      const target = (event.target as Element).closest?.('.product-what span, h1 span, .takeaway-word span, button') ?? null
      if (!target || target === last) { last = target; return }
      last = target
      const place = [...target.parentElement!.children].indexOf(target)
      if (target.matches('.product-what span')) note(scale[place % scale.length], 0, .3, .05, 'triangle')
      else if (target.matches('button')) note(1200, 0, .07, .03)
      else note(scale[place % scale.length] * 2, 0, .5, .05)
    }
    function click(event: Event) {
      if ((event.target as Element).closest?.('.tear')) [0, .05, .1, .16].forEach((delay, index) => note(900 - index * 130, delay, .09, .05, 'sawtooth', 300))
    }
    let current = -1, ticked = window.scrollY, when = 0
    function scroll() {
      const middle = window.innerHeight * .5
      let section = 0
      sections.forEach(([selector], index) => { const box = document.querySelector(selector)?.getBoundingClientRect(); if (box && box.top < middle) section = index })
      if (current >= 0 && section !== current) { note(180, 0, .7, .06, 'sine', section > current ? 720 : 90); chord(sections[section][1]) }
      current = section
      // A soft tick for every stretch of page travelled, pitched by how far down it is.
      if (Math.abs(window.scrollY - ticked) > 90 && performance.now() - when > 70) {
        note(scale[Math.floor(window.scrollY / 90) % scale.length] / 2, 0, .09, .025, 'triangle')
        ticked = window.scrollY; when = performance.now()
      }
    }
    scroll()
    document.addEventListener('pointerover', over)
    document.addEventListener('click', click)
    window.addEventListener('scroll', scroll, { passive: true })
    return () => { document.removeEventListener('pointerover', over); document.removeEventListener('click', click); window.removeEventListener('scroll', scroll) }
  }, [on, audio])

  // Browsers only allow audio to start from a click, so the context is made here.
  function toggle() {
    if (!on) {
      const context = audio ?? (window.AudioContext ? new window.AudioContext() : null)
      void context?.resume()
      setAudio(context)
    }
    setOn(!on)
  }

  return <button type="button" className="sound-toggle" aria-pressed={on} aria-label="Sound effects" onClick={toggle}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 9v6h4l5 4V5L7 9H3Z" />
      {on ? <path d="M16 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" /> : <path d="m16 10 5 5m0-5-5 5" />}
    </svg>
    {on ? 'Sound on' : 'Sound off'}
  </button>
}
