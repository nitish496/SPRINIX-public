import { useEffect, useRef, type RefObject } from 'react'

const vertexCode = `
  attribute vec2 point;
  varying vec2 uv;
  void main() {
    uv = (point + 1.0) * 0.5;
    gl_Position = vec4(point, 0.0, 1.0);
  }
`

const fragmentCode = `
  precision mediump float;
  varying vec2 uv;
  uniform sampler2D photo;
  uniform vec2 visiblePhoto;
  uniform vec2 photoInset;
  uniform float time;

  void main() {
    vec2 scene = vec2(uv.x, mix(0.67, 1.0, 1.0 - uv.y));
    float depth = smoothstep(0.67, 0.99, scene.y);
    float distance = log(1.0 + (scene.y - 0.67) * 15.0);
    float wave = sin(scene.x * 24.0 + distance * 32.0 - time * 1.6);
    float crossWave = sin(scene.x * -46.0 + distance * 47.0 - time * 2.1);
    float swell = sin(scene.x * 9.0 + distance * 12.0 - time * 0.75);
    scene += depth * vec2(
      wave * 0.0028 + crossWave * 0.0015 + swell * 0.0055,
      wave * 0.0018 + crossWave * 0.0012
    );
    vec2 samplePoint = clamp(scene, 0.0, 1.0) * visiblePhoto + photoInset;
    vec3 color = texture2D(photo, samplePoint).rgb;
    float glint = depth * (crossWave * 0.014 + wave * 0.012 + swell * 0.016);
    gl_FragColor = vec4(color + glint, 1.0);
  }
`

function buildProgram(gl: WebGLRenderingContext) {
  const program = gl.createProgram()
  if (!program) return null

  for (const [type, source] of [[gl.VERTEX_SHADER, vertexCode], [gl.FRAGMENT_SHADER, fragmentCode]] as const) {
    const shader = gl.createShader(type)
    if (!shader) { gl.deleteProgram(program); return null }
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program
  gl.deleteProgram(program)
  return null
}

export default function WaterMotion({ image }: { image: RefObject<HTMLImageElement | null> }) {
  const surface = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = surface.current
    const source = image.current
    if (!canvas || !source) return
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches || !('WebGLRenderingContext' in window)) return
    const gl = canvas.getContext('webgl', { antialias: false, depth: false, stencil: false })
    if (!gl) return
    const program = buildProgram(gl)
    if (!program) return
    const vertexBuffer = gl.createBuffer()
    const texture = gl.createTexture()
    if (!vertexBuffer || !texture) {
      gl.deleteProgram(program)
      gl.deleteBuffer(vertexBuffer)
      gl.deleteTexture(texture)
      return
    }

    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const point = gl.getAttribLocation(program, 'point')
    gl.enableVertexAttribArray(point)
    gl.vertexAttribPointer(point, 2, gl.FLOAT, false, 0, 0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const visiblePhoto = gl.getUniformLocation(program, 'visiblePhoto')
    const photoInset = gl.getUniformLocation(program, 'photoInset')
    const time = gl.getUniformLocation(program, 'time')

    let ready = false
    let frame = 0
    let last = -Infinity
    let start: number | undefined

    function size() {
      if (!gl || !canvas || !source || !ready) return
      const width = source.clientWidth
      const height = source.clientHeight
      if (!width || !height) return
      const scale = Math.max(width / source.naturalWidth, height / source.naturalHeight)
      const visibleX = width / (source.naturalWidth * scale)
      const visibleY = height / (source.naturalHeight * scale)
      gl.uniform2f(visiblePhoto, visibleX, visibleY)
      gl.uniform2f(photoInset, (1 - visibleX) * .5, (1 - visibleY) * .62)

      const resolution = Math.min(1, 1100 / width)
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * resolution))
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * resolution))
      gl.viewport(0, 0, canvas.width, canvas.height)
    }

    function draw(now: number) {
      frame = 0
      if (!gl || !canvas || !ready || motion.matches || document.hidden || gl.isContextLost()) return
      if (now - last >= 1000 / 30 - 2) {
        start ??= now
        last = now
        gl.uniform1f(time, (now - start) / 1000)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        canvas.dataset.ready = 'true'
      }
      frame = requestAnimationFrame(draw)
    }

    function wake() {
      if (motion.matches || document.hidden) {
        cancelAnimationFrame(frame)
        frame = 0
      } else if (ready && !frame) {
        frame = requestAnimationFrame(draw)
      }
    }

    function load() {
      if (!gl || !source?.naturalWidth || ready) return
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source)
      ready = true
      size()
      wake()
    }

    const layout = 'ResizeObserver' in window ? new ResizeObserver(size) : null
    layout?.observe(source)
    if (source.complete) load()
    else source.addEventListener('load', load)
    window.addEventListener('resize', size)
    motion.addEventListener('change', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      cancelAnimationFrame(frame)
      layout?.disconnect()
      source.removeEventListener('load', load)
      window.removeEventListener('resize', size)
      motion.removeEventListener('change', wake)
      document.removeEventListener('visibilitychange', wake)
      gl.deleteProgram(program)
      gl.deleteBuffer(vertexBuffer)
      gl.deleteTexture(texture)
    }
  }, [image])

  return <canvas className="takeaway-water" ref={surface} aria-hidden="true" />
}
