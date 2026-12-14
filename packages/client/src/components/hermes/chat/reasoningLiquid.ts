// Mirrored in the independent Studio and uni-app builds. Only the view layer owns the canvas.
export interface LiquidSelection {
  index: number
  count: number
  effort: string
}

const intensity = new Map<string, number>([
  ['', 0], ['auto', 0], ['none', 0], ['disabled', 0], ['minimal', 0.6],
  ['low', 1], ['medium', 2], ['enabled', 2], ['high', 3], ['xhigh', 4],
  ['max', 5], ['ultra', 5],
])

// Position follows the catalog. Color follows the effort, even on a two-option model.
export function liquidTarget({ index, count, effort }: LiquidSelection) {
  const position = count > 1 ? Math.max(0, Math.min(1, index / (count - 1))) : 0
  return { position, level: intensity.get(effort) ?? position * 5 }
}

const colors = [
  [[14, 122, 182], [42, 174, 231]],
  [[9, 148, 205], [78, 220, 235]],
  [[34, 78, 209], [73, 153, 255]],
  [[71, 58, 208], [149, 84, 249]],
  [[134, 45, 218], [250, 42, 141]],
  [[254, 134, 40], [255, 195, 61]],
]

function colorAt(level: number, side: number) {
  const start = colors[Math.floor(level)]![side]!
  const end = colors[Math.ceil(level)]![side]!
  return start.map((value, i) => Math.round(value + (end[i]! - value) * (level % 1)))
}

const fragment = `
precision highp float;
uniform vec2 res;
uniform float t;
uniform float level;
uniform float amount;
uniform vec3 leftColor;
uniform vec3 rightColor;

vec2 random2(vec2 p) {
  vec3 a=fract(p.xyx*vec3(.1031,.1030,.0973));
  a+=dot(a,a.yzx+33.33);
  return fract((a.xx+a.yz)*a.zy);
}
float noise(vec2 p) {
  vec2 i=floor(p),f=fract(p);
  f=f*f*(3.-2.*f);
  return mix(mix(random2(i).x,random2(i+vec2(1,0)).x,f.x),
             mix(random2(i+vec2(0,1)).x,random2(i+vec2(1)).x,f.x),f.y);
}
// The two nearest moving points define a refracted ridge.
vec2 cells(vec2 p,float time) {
  vec2 a=floor(p),f=fract(p);
  float d=8., next=8.;
  for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++){
    vec2 b=vec2(float(i),float(j));
    vec2 r=random2(a+b);
    vec2 c=b+.5+.39*sin(6.283*r+time*(.74+.53*r.yx))-f;
    float dist=dot(c,c);
    next=min(next,max(dist,d));
    d=min(d,dist);
  }
  return vec2(sqrt(next)-sqrt(d),sqrt(d));
}
float sparks(vec2 p,float time,float layer){
  p.x+=layer*7.7;
  vec2 id=floor(p);
  vec2 seed=random2(id+layer*31.7);
  float age=fract(seed.x*5.3+time*(.46+seed.y*.68));
  float life=sin(3.14159*age);
  vec2 center=vec2(.19+seed.x*.62+.085*sin(seed.y*20.+age*3.2),.17+seed.y*.43+age*.25);
  float d=length((fract(p)-center)*vec2(1.55,1.0));
  float size=.029+seed.y*.033;
  return life*life*(1.-smoothstep(.016,size,d)+.24*exp(-d*d*89.));
}
void main(){
  vec2 uv=gl_FragCoord.xy/res;
  float across=uv.x/max(.01,amount);
  float x=uv.x*res.x/res.y;
  float y=uv.y;
  float hot=smoothstep(4.04,4.97,level);
  float power=smoothstep(.1,4.3,level);
  float speed=t;
  vec2 p=vec2(x*.392-speed*.445,y*1.64+.15*sin(.61*x+speed*.74)+.2);
  vec2 q=vec2(noise(p*1.15+vec2(.17*speed,-.32*speed)),noise(vec2(p.x*1.38+.42*speed,p.y*.86+.3*speed)+19.83));
  vec2 u=p+vec2(.64,.88)*(q-.5);
  vec2 wobble=vec2(noise(u*2.9-speed*.44+9.4),noise(u*3.9+speed*.34+6.))-.5;
  u+=wobble*vec2(.18,.16);
  u+=vec2(.069*sin(8.*u.y+speed*1.2+u.x*1.8),.048*sin(7.*u.x-speed*.75+u.y*2.1));
  vec2 edge=cells(u+vec2(.1,1.4),speed*1.3);
  float line=1.-smoothstep(.0,.097,edge.x);
  float bloom=1.-smoothstep(.02,.25,edge.x);
  float sparkle=.5+.5*noise(vec2(p.x*2.+speed*.4,p.y*1.2));
  vec3 col=mix(leftColor,rightColor,smoothstep(-.15,1.15,across));
  float clouds=noise(u*.91+vec2(.48*speed,-.46*speed));
  col+=vec3(.107,.101,.165)*((q.y-.5)*1.2+(clouds-.5)*.8+.6*(.45-edge.y));
  col+=vec3(.04,.023,.055)*(.5-y);
  float caustics=(.35*line+.17*bloom)*sparkle*(.15+.85*power);
  col=mix(col,vec3(1.,.93,1.),caustics);
  if(hot>.001){
    vec2 h=vec2(x*.438-speed*.77,y*1.3);
    float fuel=noise(h*.83-vec2(.0,speed*.22));
    float r=noise(vec2(h.x*.72+fuel*1.2,h.y*1.14+q.x*.57-.28*speed)+13.2);
    float g=noise(h*vec2(.47,1.65)+vec2(-.38*speed,2.*r+.1*speed)+27.2);
    float current=sin(h.y*4.1+r*4.2+1.45*fuel+sin(h.x+.4*speed));
    float heat=smoothstep(.1,.93,r*.55+g*.32+.17*y+.16*across+.1*current-.09);
    vec3 flame=mix(vec3(.95,.235,.055),vec3(1.,.605,.16),smoothstep(.0,.47,heat));
    flame=mix(flame,vec3(1.,.85,.31),smoothstep(.48,1.1,heat));
    flame+=vec3(.042,.075,.099)*(fuel+.32*y);
    float fire=sparks(vec2(x/1.55,y),speed,0.)+sparks(vec2(x/1.55,y),speed,1.)+sparks(vec2(x/1.55,y),speed,2.);
    flame=mix(flame,vec3(1.,1.,.67),min(1.,fire*1.4));
    flame+=vec3(.075,.16,.08)*fire;
    col=mix(col,flame,hot);
  }
  col+=.053*smoothstep(.92,1.,across);
  gl_FragColor=vec4(col,1.);
}
`

function createWater(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { alpha: false, depth: false, antialias: false, powerPreference: 'low-power' })
  if (!gl) return null
  const dispose = () => gl.getExtension('WEBGL_lose_context')?.loseContext()
  const program = gl.createProgram()
  const buffer = gl.createBuffer()
  if (!program || !buffer) {
    dispose()
    return null
  }
  const vertex = 'attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}'
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind)
    if (!shader) continue
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose()
    return null
  }
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  const p = gl.getAttribLocation(program, 'p')
  gl.enableVertexAttribArray(p)
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0)
  const uniform = (name: string) => gl.getUniformLocation(program, name)
  const res = uniform('res'), time = uniform('t'), power = uniform('level'), amount = uniform('amount')
  const left = uniform('leftColor'), right = uniform('rightColor')
  gl.enable(gl.SCISSOR_TEST)
  return {
    draw(phase: number, level: number, ratio: number, from: number[], to: number[]) {
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.scissor(0, 0, Math.ceil(canvas.width * ratio) + 1, canvas.height)
      gl.uniform2f(res, canvas.width, canvas.height)
      gl.uniform1f(time, phase)
      gl.uniform1f(amount, ratio)
      gl.uniform1f(power, level)
      gl.uniform3f(left, from[0]! / 255, from[1]! / 255, from[2]! / 255)
      gl.uniform3f(right, to[0]! / 255, to[1]! / 255, to[2]! / 255)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
    dispose,
  }
}

// Some Android WebViews disable WebGL. Paint moving highlights over the same CSS gradient.
function drawHighlights(ctx: CanvasRenderingContext2D, phase: number, level: number) {
  const { width, height } = ctx.canvas
  ctx.setTransform(height, 0, 0, height, 0, 0)
  ctx.clearRect(0, 0, width / height, 1)
  const hot = level > 4.5
  for (let i = 0; i < 5; i++) {
    ctx.beginPath()
    for (let x = 0; x < width / height + 0.1; x += 0.08) {
      const s = x - phase * 0.72 + i * 4.1 + 0.12 * Math.sin(3 * x + phase)
      ctx.lineTo(x, i * 0.26 + 0.14 * Math.sin(s * 1.6 + Math.sin(phase)) + 0.09 * Math.cos(s * 2 + phase + i))
    }
    ctx.lineWidth = hot ? 0.29 : 0.048
    ctx.strokeStyle = hot && i % 2 ? 'rgba(240,63,10,.4)' : 'rgba(255,255,255,.22)'
    ctx.stroke()
  }
  if (!hot) return
  for (let i = 0; i < 20; i++) {
    ctx.fillStyle = `rgba(255,255,195,${0.5 + 0.5 * Math.sin(i * 81 + phase * 4)})`
    ctx.beginPath()
    ctx.arc(i * 1.26 % (width / height), 0.5 + 0.32 * Math.sin(i * 5.2 + phase), 0.055, 0, Math.PI * 2)
    ctx.fill()
  }
}

export function mountReasoningLiquid(fill: HTMLElement, selection: LiquidSelection) {
  const track = fill.parentElement!
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
  let canvas = document.createElement('canvas')
  let water = createWater(canvas)
  let highlights: CanvasRenderingContext2D | null = null
  let target = liquidTarget(selection)
  let { position, level } = target
  let start = target
  let phase = 1.4
  let paintedLevel = -1, paintedSize = -1
  let from: number[] = [], to: number[] = []
  let width = 0, height = 0
  let frame = 0, last = 0, elapsed = 0
  let visible = true, disposed = false

  function fallback() {
    canvas.removeEventListener('webglcontextlost', fallback)
    canvas.remove()
    water = null
    canvas = document.createElement('canvas')
    highlights = canvas.getContext('2d')
    fill.appendChild(canvas)
    resize()
  }

  function resize() {
    width = track.clientWidth
    height = track.clientHeight
    const scale = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * scale)
    canvas.height = Math.round(height * scale)
    canvas.style.cssText = `display:block;max-width:none;width:${width}px;height:${height}px`
    paint()
  }

  function paint() {
    if (!width || !height) return
    // Keep one round cap visible at the first stop, aligned with the slider's thumb.
    const size = height + (width - height) * position
    if (size !== paintedSize) {
      fill.style.width = `${size}px`
      paintedSize = size
    }
    if (level !== paintedLevel) {
      from = colorAt(level, 0)
      to = colorAt(level, 1)
      fill.style.setProperty('--liquid-from', `rgb(${from})`)
      fill.style.setProperty('--liquid-to', `rgb(${to})`)
      fill.style.setProperty('--liquid-glow', `rgba(${to},${0.1 + level * 0.052})`)
      paintedLevel = level
    }
    water?.draw(phase, level, size / width, from, to)
    if (highlights) drawHighlights(highlights, phase, level)
  }

  function advance(now: number) {
    if (!fill.isConnected) return dispose()
    frame = requestAnimationFrame(advance)
    // Only the brief change of stop needs the full refresh rate.
    if (last && elapsed >= 210 && now - last < 31) return
    const delta = last ? Math.min(64, now - last) : 0
    last = now
    elapsed += delta
    const remaining = Math.max(0, 1 - elapsed / 210) ** 3
    position = target.position + (start.position - target.position) * remaining
    level = target.level + (start.level - target.level) * remaining
    phase += delta * (0.48 + level * 0.18) / 1000
    paint()
  }

  function syncMotion() {
    cancelAnimationFrame(frame)
    last = 0
    if (disposed || document.hidden || !visible) return
    if (motion.matches) {
      position = target.position
      level = target.level
      elapsed = 210
      paint()
    } else {
      frame = requestAnimationFrame(advance)
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    cancelAnimationFrame(frame)
    sizes?.disconnect()
    visibility?.disconnect()
    window.removeEventListener('resize', resize)
    document.removeEventListener('visibilitychange', syncMotion)
    motion.removeEventListener('change', syncMotion)
    canvas.removeEventListener('webglcontextlost', fallback)
    water?.dispose()
    canvas.remove()
  }

  const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize)
  const visibility = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting
    syncMotion()
  })
  if (water) {
    canvas.addEventListener('webglcontextlost', fallback)
    fill.appendChild(canvas)
    resize()
  } else fallback()
  if (sizes) sizes.observe(track)
  else window.addEventListener('resize', resize)
  visibility?.observe(track)
  document.addEventListener('visibilitychange', syncMotion)
  motion.addEventListener('change', syncMotion)
  syncMotion()
  return {
    update(next: LiquidSelection) {
      start = { position, level }
      target = liquidTarget(next)
      elapsed = 0
      if (motion.matches) syncMotion()
    },
    dispose,
  }
}
