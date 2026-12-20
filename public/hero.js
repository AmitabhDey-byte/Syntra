(() => {
  const hero = document.querySelector('.canopy');
  if (!hero) return;

  const canvas = hero.querySelector('.garden');
  const petalsCanvas = hero.querySelector('.petals');
  const petalsContext = petalsCanvas.getContext('2d');
  const go = hero.querySelector('.go');
  const pill = hero.querySelector('.hero-pill');
  const sound = hero.querySelector('.sound');
  const standalone = hero.classList.contains('standalone');
  const sequence = hero.closest('[data-canopy-sequence]');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const palette = [['#c54486','#ffc3dd'],['#c84b72','#ffd0d9'],['#8e62d3','#e5d1ff'],['#d98857','#ffdeb9'],['#a34586','#ffc4e2']];
  const random = (() => {
    let seed = 172119;
    return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  })();

  let speed = 0;
  let flight = 0;
  let travel = 0;
  let scrollPosition = window.scrollY;
  let touchY = 0;
  let time = 0;
  let burst = 0;
  let pointer = [5, 5];
  let targetPointer = [5, 5];
  let hovered = false;
  let preview = false;
  let position = 0;
  let visible = true;
  let scene = null;
  let frame = 0;
  let last = 0;
  let width = 1;
  let height = 1;
  let petals = [];
  let audio;
  let filter;
  let audioContext;

  const vertex = `
    precision mediump float;
    attribute vec3 aPlace;
    attribute vec4 aFlower;
    uniform vec2 uMouse;
    uniform vec2 uView;
    uniform float uTime, uFlight, uBurst, uStart, uTravel;
    varying float vCell, vAngle, vAlpha, vGlow, vSeed;
    void main() {
      float seed = aFlower.x;
      float z = aPlace.z;
      float phase = uFlight * (0.64 + z * 0.17) + seed * 5.5;
      float zoom = 1.0 + sin(phase) * (0.07 + z * 0.10) + uTravel * (.20 + z * .43);
      vec2 p = vec2(aPlace.x, aPlace.y - 0.30) * zoom + vec2(0.0, 0.30);
      p.x += sin(uTime * .38 + z * 1.6) * .016 + sin(uTime * .62 + seed * 32.) * .008 * z;
      p.y += cos(uTime * .29 + z * 3.) * .016 + uTravel * z * .14;
      float sizing = clamp(uView.x / uView.y, .58, 1.4);
      vec2 toPoint = p - uMouse;
      float distanceToPointer = length(toPoint * vec2(sizing, 1.));
      float hover = 1. - smoothstep(.025, .28, distanceToPointer);
      p += normalize(toPoint + vec2(.0001)) * hover * .10 * (1. - uBurst);
      float eased = smoothstep(0., 1., uBurst);
      float angle = seed * 67.;
      vec2 scatter = vec2(cos(angle), sin(angle));
      vec2 farPoint = p * .81 + scatter * (.10 + fract(seed * 19.) * .51);
      p = mix(p, farPoint, eased);
      p += vec2(sin(uTime * .7 + angle), cos(uTime * .5 + angle)) * eased * .047;
      gl_Position = vec4(p, 0., 1.);
      float size = aFlower.y * uView.y * zoom * clamp(sizing, .73, 1.);
      float orb = (6. + fract(seed * 17.) * 38.) * uView.y / 800.;
      gl_PointSize = max(2., mix(size * uStart, orb, eased));
      vSeed = seed;
      vCell = aFlower.z;
      vAngle = sin(uTime * .75 + seed * 31.) * .105 + (step(12., vCell) - step(16., vCell)) * (seed - .5) * .51;
      vAlpha = aFlower.w * clamp(1. + (zoom - 1.) * 1.5, .7, 1.) * uStart;
      vGlow = hover;
    }`;

  const fragment = `
    precision mediump float;
    uniform sampler2D uAtlas;
    uniform float uBurst;
    varying float vCell, vAngle, vAlpha, vGlow, vSeed;
    void main() {
      vec2 p = gl_PointCoord - .5;
      float c = cos(vAngle), s = sin(vAngle);
      vec2 uv = mat2(c, -s, s, c) * p + .5;
      uv.x = mix(uv.x, 1. - uv.x, step(.52, fract(vSeed * 11.)));
      vec2 offset = vec2(mod(vCell, 4.), floor(vCell / 4.));
      vec4 sprite = texture2D(uAtlas, (offset + clamp(uv, .009, .991)) * .25);
      float inside = step(0., uv.x) * step(0., uv.y) * step(uv.x, 1.) * step(uv.y, 1.);
      float violet = step(.42, fract(vSeed * 7.));
      vec3 ember = mix(vec3(1., .57, .42), vec3(.67, .48, 1.), violet);
      ember = mix(ember, vec3(1.,.40,.66), step(.68, fract(vSeed * 5.)));
      float radius = dot(p, p);
      float ball = exp(-radius * 21.) * .32 + exp(-radius * 116.) * .66;
      float leaf = step(12., vCell);
      float dust = step(16., vCell);
      vec3 color = sprite.rgb * mix(vec3(1.13,.91,1.19), vec3(.91,.62,1.01), leaf) * (1. + vGlow * 1.3);
      float alpha = sprite.a * inside * vAlpha * (1. - uBurst);
      if (dust > .5) { color = ember; alpha = ball * vAlpha * (.56 + vGlow); }
      else { color = mix(color, ember, uBurst); alpha += ball * uBurst * vAlpha * mix(.88,.30,leaf); }
      gl_FragColor = vec4(color, alpha);
    }`;

  function makeFlowers() {
    const flowers = [];
    const cells = [0, 1, 1, 2, 3, 3, 4, 5, 6, 7, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    for (const [amount, start, span, size, opacity] of [[390, .04, .37, .093, .35],[194,.22,.56,.137,.58],[90,.43,.55,.234,.85]]) {
      for (let i = 0; i < amount; i++) {
        const x = (random() * 2 - 1) * 1.23;
        const edge = Math.pow(Math.min(1.15, Math.abs(x)), 2.75);
        const ridge = .97 - edge * 1.54;
        const y = ridge + (random() - .49) * (.41 + edge * .62) + .034 * Math.sin(x * 21);
        const s = random();
        const cell = cells[Math.floor(random() * cells.length)];
        flowers.push([x, y, start + random() * span, s, size * (.39 + random() * .99), cell, opacity * (.65 + random() * .35)]);
      }
    }
    for (let i = 0; i < 185; i++) {
      const x = random() * 2.1 - 1.05;
      const y = random() * 1.9 - .85;
      flowers.push([x,y,random(),random(),.009 + random() * .035,16,.18 + random() * .45]);
    }
    return flowers;
  }

  const flowers = makeFlowers();

  function renderer(image) {
    const gl = canvas.getContext('webgl', { alpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
    if (!gl) return flatRenderer(canvas, image);
    try {
      const program = gl.createProgram();
      for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
      gl.useProgram(program);
      const buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(flowers.flat()), gl.STATIC_DRAW);
      for (const [name, count, offset] of [['aPlace',3,0],['aFlower',4,12]]) {
        const location = gl.getAttribLocation(program, name);
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, count, gl.FLOAT, false, 28, offset);
      }
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      const uniforms = Object.fromEntries(['uView','uMouse','uTime','uFlight','uBurst','uStart','uTravel','uAtlas'].map(name => [name, gl.getUniformLocation(program, name)]));
      gl.uniform1i(uniforms.uAtlas, 0);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0, 0, 0, 0);
      hero.dataset.renderer = 'webgl';
      canvas.addEventListener('webglcontextlost', event => {
        event.preventDefault();
        scene = null;
      });
      canvas.addEventListener('webglcontextrestored', () => { scene = renderer(image); schedule(); }, { once: true });
      return () => {
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform2f(uniforms.uView, canvas.width, canvas.height);
        gl.uniform2f(uniforms.uMouse, ...pointer);
        gl.uniform1f(uniforms.uTime, time);
        gl.uniform1f(uniforms.uFlight, flight);
        gl.uniform1f(uniforms.uTravel, travel);
        gl.uniform1f(uniforms.uBurst, burst);
        gl.uniform1f(uniforms.uStart, motion.matches ? 1 : Math.min(1, .72 + time * .38));
        gl.drawArrays(gl.POINTS, 0, flowers.length);
      };
    } catch (error) {
      hero.dataset.rendererFallback = error.message;
      const replacement = document.createElement('canvas');
      replacement.className = canvas.className;
      replacement.setAttribute('aria-hidden', 'true');
      canvas.replaceWith(replacement);
      return flatRenderer(replacement, image);
    }
  }

  function flatRenderer(layer, image) {
    const context = layer.getContext('2d');
    hero.dataset.renderer = 'canvas';
    return () => {
      if (!context) return;
      if (layer.width !== Math.round(width) || layer.height !== Math.round(height)) {
        layer.width = Math.round(width); layer.height = Math.round(height);
      }
      context.clearRect(0, 0, width, height);
      const cell = image.width / 4;
      for (const [x,y,z,seed,size,index,opacity] of flowers) {
        const zoom = 1 + Math.sin(flight * (.64 + z * .17) + seed * 5.5) * (.07 + z * .1) + travel * (.20 + z * .43);
        let px = x * zoom + Math.sin(time * .38 + z * 1.6) * .015;
        let py = (y - .30) * zoom + .30 + Math.cos(time * .29 + z * 3) * .015 + travel * z * .14;
        const distance = Math.hypot((px - pointer[0]) * Math.min(1.4, width / height), py - pointer[1]);
        const glow = Math.max(0, 1 - distance / .24) * (1 - burst);
        const angle = Math.atan2(py - pointer[1], px - pointer[0]);
        px += Math.cos(angle) * glow * .11;
        py += Math.sin(angle) * glow * .11;
        const scale = burst * burst * (3 - 2 * burst);
        px = (1 + px * (1 - .19 * scale) + Math.cos(seed * 67) * scale * .51) * width / 2;
        py = (1 - py * (1 - .19 * scale) - Math.sin(seed * 67) * scale * .51) * height / 2;
        const diameter = height * size * zoom * Math.min(1, width / height + .32);
        if (index < 16) {
          context.globalAlpha = Math.min(1, (opacity + glow * .35) * (1 - burst));
          context.drawImage(image, index % 4 * cell, Math.floor(index / 4) * cell, cell, cell,
            px - diameter / 2, py - diameter / 2, diameter, diameter);
        }
        if (burst > .01 || index === 16) {
          const radius = .6 + seed * 3.2;
          context.globalAlpha = opacity * (index === 16 ? .7 : burst);
          context.fillStyle = palette[Math.floor(seed * palette.length)][1];
          context.beginPath(); context.arc(px, py, radius, 0, Math.PI * 2); context.fill();
        }
      }
      context.globalAlpha = 1;
    };
  }

  const glyphs = palette.map(([deep, light]) => [0, 1.5, 4, 8].map(blur => {
    const glyph = document.createElement('canvas');
    glyph.width = glyph.height = 80;
    const g = glyph.getContext('2d');
    g.translate(40, 40);
    g.filter = `blur(${blur}px)`;
    const fill = g.createLinearGradient(0, -22, 0, 25);
    fill.addColorStop(0, light);
    fill.addColorStop(1, deep);
    g.fillStyle = fill;
    g.beginPath();
    g.moveTo(0, -15); g.lineTo(-3, -19);
    g.bezierCurveTo(-29, -26, -22, 11, 0, 24);
    g.bezierCurveTo(23, 10, 29, -26, 3, -19); g.closePath(); g.fill();
    return glyph;
  }));

  function petal(initial) {
    const z = random();
    return { x: random() * width, y: initial ? random() * height : -60 - random() * 260, z,
      size: 8 + z * z * 42, speed: 18 + z * 46 + random() * 10, phase: random() * 6.28,
      spin: (random() - .5) * 1.6, sway: 14 + random() * 30, rate: .5 + random() * .9,
      flip: 1.2 + random() * 2.2, color: Math.floor(random() * 5) };
  }

  function drawPetals(dt) {
    petalsContext.clearRect(0, 0, width, height);
    for (let i = 0; i < petals.length; i++) {
      const p = petals[i];
      p.y += dt * p.speed * (1 + burst * .6);
      p.x += dt * burst * (p.x - width / 2) / (width / 2) * (48 + p.z * 130);
      if (p.y > height + 55 || p.x < -80 || p.x > width + 80) petals[i] = petal(false);
      const nearby = Math.abs(pointer[0]) <= 1 && Math.abs(pointer[1]) <= 1;
      const x = p.x + Math.sin(time * p.rate + p.phase) * p.sway - (nearby ? pointer[0] * 21 * p.z : 0);
      const y = p.y + (nearby ? pointer[1] * 14 * p.z : 0);
      const flip = Math.abs(Math.cos(p.phase + time * p.flip));
      const blur = p.z > .88 ? 3 : p.z > .72 ? 2 : p.z < .12 ? 1 : 0;
      petalsContext.save();
      petalsContext.translate(x, y);
      petalsContext.rotate(p.phase + p.spin * time);
      petalsContext.scale(.25 + flip * .75, 1);
      petalsContext.globalAlpha = (.37 + p.z * .43) * (.55 + .45 * flip);
      petalsContext.drawImage(glyphs[p.color][blur], -p.size / 2, -p.size / 2, p.size, p.size);
      petalsContext.restore();
    }
  }

  function resize() {
    const bounds = hero.getBoundingClientRect();
    width = bounds.width; height = bounds.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.7);
    for (const layer of [canvas, petalsCanvas]) {
      layer.width = Math.round(width * dpr);
      layer.height = Math.round(height * dpr);
    }
    petalsContext.setTransform(dpr, 0, 0, dpr, 0, 0);
    petals = Array.from({ length: Math.round(Math.min(80, Math.max(30, width * height / 18000))) }, () => petal(true));
    schedule();
  }

  function draw(now) {
    frame = 0;
    const dt = last ? Math.min((now - last) / 1000, .05) : 0;
    last = now;
    if (!motion.matches) {
      time += dt;
      burst += ((hovered || preview ? 1 : 0) - burst) * Math.min(1, dt * (hovered || preview ? 3.6 : 3.1));
      speed *= Math.pow(.12, dt);
      if (!hovered && !preview) position += dt * (.14 + speed);
      flight += (position - flight) * Math.min(1, dt * 3.5);
      const next = (value, index) => value + (targetPointer[index] - value) * Math.min(1, dt * 10);
      pointer = pointer.map(next);
    } else {
      burst = 0; travel = 0; pointer = [5, 5];
    }
    scene?.();
    if (petalsContext) drawPetals(motion.matches ? 0 : dt);
    if (visible && !document.hidden && !motion.matches) schedule();
  }

  function schedule() {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(draw);
  }

  function scroll(delta) {
    if (motion.matches) return;
    position += delta * .0021;
    speed = Math.max(-1.4, Math.min(1.4, delta * .008));
  }

  function togglePreview() {
    preview = !preview;
    go.setAttribute('aria-pressed', String(preview));
    updateSound();
  }

  function updateSound() {
    if (filter) filter.frequency.setTargetAtTime(hovered || preview ? 420 : 2800, audioContext.currentTime, .25);
  }

  hero.addEventListener('pointermove', event => {
    const bounds = hero.getBoundingClientRect();
    targetPointer = [(event.clientX - bounds.left) / width * 2 - 1, 1 - (event.clientY - bounds.top) / height * 2];
  });
  hero.addEventListener('pointerleave', () => { targetPointer = [5, 5]; });
  for (const event of ['pointerenter', 'pointerleave', 'focus', 'blur']) {
    go.addEventListener(event, () => {
      hovered = event === 'pointerenter' || event === 'focus';
      updateSound();
    });
  }
  if (standalone) {
    go.addEventListener('click', togglePreview);
    pill.addEventListener('click', togglePreview);
    hero.addEventListener('wheel', event => { event.preventDefault(); scroll(event.deltaY * (event.deltaMode === 1 ? 16 : 1)); }, { passive: false });
    hero.addEventListener('touchstart', event => { touchY = event.touches[0].clientY; }, { passive: true });
    hero.addEventListener('touchmove', event => { const y = event.touches[0].clientY; scroll((touchY - y) * 3.1); touchY = y; }, { passive: true });
    document.addEventListener('keydown', event => {
      const distance = { ArrowDown: 140, ArrowUp: -140, PageDown: 470, PageUp: -470 }[event.key];
      if (distance) { event.preventDefault(); scroll(distance); }
    });
  } else if (sequence) {
    hero.addEventListener('relay:travel', event => {
      travel = motion.matches ? 0 : event.detail;
      schedule();
    });
  } else {
    window.addEventListener('scroll', () => {
      if (visible) scroll(window.scrollY - scrollPosition);
      scrollPosition = window.scrollY;
    }, { passive: true });
  }

  sound.addEventListener('click', async () => {
    if (audio && !audio.paused) {
      audio.pause();
      sound.setAttribute('aria-pressed', 'false');
      return;
    }
    try {
      if (!audio) {
        audio = new Audio(hero.dataset.audio);
        audio.loop = true;
        audio.volume = .38;
        if (window.AudioContext) {
          audioContext = new AudioContext();
          const media = audioContext.createMediaElementSource(audio);
          filter = audioContext.createBiquadFilter();
          filter.type = 'lowpass';
          media.connect(filter).connect(audioContext.destination);
          updateSound();
        }
      }
      if (audioContext) await audioContext.resume();
      await audio.play();
      sound.setAttribute('aria-pressed', 'true');
    } catch { sound.setAttribute('aria-pressed', 'false'); }
  });

  const image = new Image();
  const loader = document.createElement('div');
  loader.className = 'canopy-loader';
  loader.setAttribute('aria-hidden', 'true');
  loader.append(document.createElement('span'));
  hero.append(loader);
  function dismissLoader() {
    loader.classList.add('gone');
    setTimeout(() => loader.remove(), 850);
  }
  image.onload = () => {
    scene = renderer(image);
    hero.querySelector('.hero-copy').classList.add('is-ready');
    dismissLoader();
    schedule();
  };
  image.onerror = dismissLoader;
  image.src = hero.dataset.atlas;
  new ResizeObserver(resize).observe(hero);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) { last = 0; schedule(); }
  }).observe(hero);
  motion.addEventListener('change', schedule);
  document.addEventListener('visibilitychange', () => { last = 0; schedule(); });
  resize();
})();
