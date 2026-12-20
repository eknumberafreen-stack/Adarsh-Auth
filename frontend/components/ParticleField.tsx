'use client'

import { useEffect, useRef } from 'react'

interface ParticleFieldProps {
  className?: string
  particleColor?: string
  lineColor?: string
  count?: number
}

export default function ParticleField({
  className = 'absolute inset-0 pointer-events-none',
  particleColor = 'rgba(148, 163, 184, 0.24)',
  lineColor = 'rgba(99, 102, 241, 0.1)',
  count = 70,
}: ParticleFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      return
    }
    const context = canvas.getContext('2d')
    if (!context) return

    let frameId = 0
    let lastDraw = 0
    let paused = document.visibilityState === 'hidden'
    const isMobile = window.innerWidth < 768
    const effectiveCount = Math.min(count, isMobile ? 16 : 28)
    const maxDist = isMobile ? 95 : 115
    const maxDistSq = maxDist * maxDist
    const frameIntervalMs = isMobile ? 55 : 42 // ~18fps mobile / ~24fps desktop (cuts GPU blur churn dramatically)

    const resize = () => {
      canvas.width = window.innerWidth
      canvas.height = window.innerHeight
    }

    resize()
    window.addEventListener('resize', resize, { passive: true })

    const particles = Array.from({ length: effectiveCount }, () => ({
      x: Math.random() * canvas.width,
      y: Math.random() * canvas.height,
      radius: Math.random() * 1.4 + 0.3,
      dx: (Math.random() - 0.5) * 0.45,
      dy: (Math.random() - 0.5) * 0.45,
    }))

    const draw = (now: number) => {
      if (paused) return
      frameId = requestAnimationFrame(draw)
      if (now - lastDraw < frameIntervalMs) return
      lastDraw = now

      const w = canvas.width
      const h = canvas.height
      context.clearRect(0, 0, w, h)

      context.strokeStyle = lineColor
      context.lineWidth = 0.5
      for (let i = 0; i < particles.length; i += 1) {
        const pi = particles[i]
        for (let j = i + 1; j < particles.length; j += 1) {
          const pj = particles[j]
          const dx = pi.x - pj.x
          const dy = pi.y - pj.y
          const distSq = dx * dx + dy * dy

          if (distSq < maxDistSq) {
            const alpha = 0.14 * (1 - distSq / maxDistSq)
            context.beginPath()
            context.globalAlpha = alpha
            context.moveTo(pi.x, pi.y)
            context.lineTo(pj.x, pj.y)
            context.stroke()
          }
        }
      }

      context.globalAlpha = 1
      context.fillStyle = particleColor
      for (let i = 0; i < particles.length; i += 1) {
        const p = particles[i]
        context.beginPath()
        context.arc(p.x, p.y, p.radius, 0, Math.PI * 2)
        context.fill()

        p.x += p.dx
        p.y += p.dy
        if (p.x < 0 || p.x > w) p.dx *= -1
        if (p.y < 0 || p.y > h) p.dy *= -1
      }
    }

    const handleVisibility = () => {
      paused = document.visibilityState === 'hidden'
      if (!paused) {
        lastDraw = 0
        cancelAnimationFrame(frameId)
        frameId = requestAnimationFrame(draw)
      } else {
        cancelAnimationFrame(frameId)
      }
    }

    document.addEventListener('visibilitychange', handleVisibility)
    if (!paused) {
      frameId = requestAnimationFrame(draw)
    }

    return () => {
      cancelAnimationFrame(frameId)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [count, lineColor, particleColor])

  return <canvas ref={canvasRef} className={className} />
}
