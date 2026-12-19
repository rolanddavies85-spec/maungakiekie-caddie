'use strict';
/* Kaddify v48 — Pure WebGL1 3D LiDAR Course Flyover View
   Zero external dependencies. Real 1 m LiDAR DEM mesh + draped single-zoom aerial mosaic
   + batched LiDAR 3D trees + glowing physics shot trajectory arc + tee-to-green flyover. */
(function () {
  const VERT_EXAG = 1.6;
  const PI = Math.PI;
  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeInOut = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  /* ---------- minimal mat4 / vec3 math ---------- */
  function mat4Perspective(fovRad, aspect, near, far) {
    const f = 1 / Math.tan(fovRad / 2), nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0
    ]);
  }
  function mat4LookAt(eye, ctr, up) {
    let zx = eye[0] - ctr[0], zy = eye[1] - ctr[1], zz = eye[2] - ctr[2];
    let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
      -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
      -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
      1
    ]);
  }
  function mat4Mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
      o[c * 4]     = a[0] * b0 + a[4] * b1 + a[8]  * b2 + a[12] * b3;
      o[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9]  * b2 + a[13] * b3;
      o[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
      o[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    return o;
  }

  /* ---------- GLSL shaders ---------- */
  const SKY_VS = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.9999, 1.0);
    }`;
  const SKY_FS = `
    precision mediump float;
    varying vec2 vUv;
    uniform float uHorizon;
    void main() {
      vec3 horizon = vec3(0.78, 0.87, 0.94);
      vec3 midSky  = vec3(0.42, 0.68, 0.89);
      vec3 zenith  = vec3(0.18, 0.42, 0.68);
      float t = clamp((vUv.y - uHorizon) / max(1.0 - uHorizon, 0.08), 0.0, 1.0);
      vec3 sky = mix(horizon, mix(midSky, zenith, pow(t, 0.75)), smoothstep(0.0, 0.78, t));
      // Below the horizon, keep the exact atmospheric mist colour so terrain edges melt seamlessly
      vec3 col = vUv.y <= uHorizon ? horizon : sky;
      gl_FragColor = vec4(col, 1.0);
    }`;

  const TERRAIN_VS = `
    attribute vec3 aPos;
    attribute vec3 aNorm;
    attribute vec2 aUv;
    attribute float aEdge;
    uniform mat4 uMVP;
    uniform vec3 uCamPos;
    varying vec2 vUv;
    varying vec3 vNorm;
    varying float vDist;
    varying float vEdge;
    void main() {
      vUv = aUv;
      vNorm = aNorm;
      vEdge = aEdge;
      vDist = length(aPos - uCamPos);
      gl_Position = uMVP * vec4(aPos, 1.0);
    }`;
  const TERRAIN_FS = `
    precision mediump float;
    uniform sampler2D uTex;
    uniform vec3 uSunDir;
    uniform vec3 uFogCol;
    uniform float uFogStart;
    uniform float uFogEnd;
    varying vec2 vUv;
    varying vec3 vNorm;
    varying float vDist;
    varying float vEdge;
    void main() {
      vec3 tex = texture2D(uTex, vUv).rgb;
      vec3 n = normalize(vNorm);
      float ndl = clamp(dot(n, uSunDir), 0.0, 1.0);
      // Warm sunlit directional relief + crisp cool sky fill so slopes and mounds pop
      vec3 sunCol = vec3(1.06, 1.03, 0.96);
      vec3 skyCol = vec3(0.76, 0.85, 0.96);
      vec3 light = skyCol * 0.56 + sunCol * (0.58 * ndl);
      // Subtle ambient occlusion in steep hollows
      float slopeAo = 0.88 + 0.12 * clamp(n.y, 0.0, 1.0);
      vec3 col = tex * light * slopeAo;
      // Gentle aerial saturation lift so turf stays lively in sunlight
      float luma = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(vec3(luma), col, 1.08);
      // Smooth distance fog + perimeter fade into horizon mist
      float fog = clamp((vDist - uFogStart) / (uFogEnd - uFogStart), 0.0, 1.0);
      fog = fog * fog * 0.68;
      float edgeFog = 1.0 - smoothstep(0.0, 0.20, vEdge);
      float f = clamp(max(fog, edgeFog * edgeFog), 0.0, 1.0);
      col = mix(col, uFogCol, f);
      gl_FragColor = vec4(col, 1.0);
    }`;

  const SOLID_VS = `
    attribute vec3 aPos;
    attribute vec3 aNorm;
    attribute vec4 aCol;
    uniform mat4 uMVP;
    uniform vec3 uCamPos;
    varying vec3 vNorm;
    varying vec4 vCol;
    varying float vDist;
    void main() {
      vNorm = aNorm;
      vCol = aCol;
      vDist = length(aPos - uCamPos);
      gl_Position = uMVP * vec4(aPos, 1.0);
    }`;
  const SOLID_FS = `
    precision mediump float;
    uniform vec3 uSunDir;
    uniform vec3 uFogCol;
    uniform float uFogStart;
    uniform float uFogEnd;
    uniform float uUnlit;
    varying vec3 vNorm;
    varying vec4 vCol;
    varying float vDist;
    void main() {
      vec3 col = vCol.rgb;
      if (uUnlit < 0.5) {
        vec3 n = normalize(vNorm);
        float ndl = clamp(dot(n, uSunDir), 0.0, 1.0);
        float hemi = 0.5 + 0.5 * n.y;
        col *= (0.48 + 0.26 * hemi + 0.44 * ndl);
      }
      float fog = clamp((vDist - uFogStart) / (uFogEnd - uFogStart), 0.0, 1.0);
      fog = fog * fog * (uUnlit > 0.5 ? 0.25 : 0.65);
      col = mix(col, uFogCol, fog);
      gl_FragColor = vec4(col, vCol.a);
    }`;

  function compileShader(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      console.error('3D shader error:', gl.getShaderInfoLog(s));
      gl.deleteShader(s);
      return null;
    }
    return s;
  }
  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error('3D link error:', gl.getProgramInfoLog(p));
      gl.deleteProgram(p);
      return null;
    }
    return p;
  }

  /* ---------- deterministic PRNG for natural tree groves ---------- */
  function mulberry32(seed) {
    let a = seed | 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- 3D geometry builders ---------- */
  function makeMeshBuilder() {
    const pos = [], norm = [], col = [], idx = [];
    let vCount = 0;
    function addVert(x, y, z, nx, ny, nz, r, g, b, a) {
      pos.push(x, y, z);
      norm.push(nx, ny, nz);
      col.push(r, g, b, a);
      return vCount++;
    }
    function addTri(a, b, c) { idx.push(a, b, c); }
    function addCone(cx, baseY, cz, rBot, rTop, h, segs, cBot, cTop, a = 1) {
      const topY = baseY + h;
      const slope = (rBot - rTop) / (h || 1);
      const ny = slope / Math.hypot(1, slope);
      const nr = 1 / Math.hypot(1, slope);
      const start = vCount;
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * PI * 2, ca = Math.cos(ang), sa = Math.sin(ang);
        addVert(cx + rBot * ca, baseY, cz + rBot * sa, ca * nr, ny, sa * nr, cBot[0], cBot[1], cBot[2], a);
        addVert(cx + rTop * ca, topY,  cz + rTop * sa, ca * nr, ny, sa * nr, cTop[0], cTop[1], cTop[2], a);
      }
      for (let i = 0; i < segs; i++) {
        const k = start + i * 2;
        addTri(k, k + 2, k + 1);
        addTri(k + 1, k + 2, k + 3);
      }
    }
    function addDisc(cx, y, cz, rIn, rOut, segs, cIn, cOut, aIn = 1, aOut = 1) {
      const start = vCount;
      for (let i = 0; i <= segs; i++) {
        const ang = (i / segs) * PI * 2, ca = Math.cos(ang), sa = Math.sin(ang);
        addVert(cx + rIn * ca,  y, cz + rIn * sa,  0, 1, 0, cIn[0],  cIn[1],  cIn[2],  aIn);
        addVert(cx + rOut * ca, y, cz + rOut * sa, 0, 1, 0, cOut[0], cOut[1], cOut[2], aOut);
      }
      for (let i = 0; i < segs; i++) {
        const k = start + i * 2;
        addTri(k, k + 1, k + 2);
        addTri(k + 1, k + 3, k + 2);
      }
    }
    function addRibbon(pts, halfW, colFn) {
      // pts: [{x,y,z,t}], builds a 3D cross-ribbon (horizontal + vertical) so it reads from every angle
      for (let pass = 0; pass < 2; pass++) {
        const start = vCount;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
          let dx = next.x - prev.x, dy = next.y - prev.y, dz = next.z - prev.z;
          const dl = Math.hypot(dx, dy, dz) || 1;
          dx /= dl; dy /= dl; dz /= dl;
          let sx, sy, sz;
          if (pass === 0) {
            // side vector perpendicular to path and up
            sx = -dz; sy = 0; sz = dx;
            const sl = Math.hypot(sx, sz) || 1; sx /= sl; sz /= sl;
          } else {
            // vertical vector perpendicular to path and side
            let px = -dz, pz = dx; const pl = Math.hypot(px, pz) || 1; px /= pl; pz /= pl;
            sx = dy * pz; sy = dz * px - dx * pz; sz = -dy * px;
            const sl = Math.hypot(sx, sy, sz) || 1; sx /= sl; sy /= sl; sz /= sl;
          }
          const c = colFn(p.t);
          const w = typeof halfW === 'function' ? halfW(p.t) : halfW;
          addVert(p.x - sx * w, p.y - sy * w, p.z - sz * w, 0, 1, 0, c[0], c[1], c[2], c[3]);
          addVert(p.x + sx * w, p.y + sy * w, p.z + sz * w, 0, 1, 0, c[0], c[1], c[2], c[3]);
        }
        for (let i = 0; i < pts.length - 1; i++) {
          const k = start + i * 2;
          addTri(k, k + 1, k + 2);
          addTri(k + 1, k + 3, k + 2);
        }
      }
    }
    return { pos, norm, col, idx, addVert, addTri, addCone, addDisc, addRibbon, count: () => vCount };
  }

  /* ---------- Controller state ---------- */
  let S3 = null;

  function ensureDOM() {
    let root = document.getElementById('view3d');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'view3d';
    root.className = 'view3d';
    root.hidden = true;
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', '3D Hole Flyover');
    root.innerHTML =
      
      '<div class="v3top">' +
        '<button type="button" class="v3pill v3exit" id="v3-exit" aria-label="Return to 2D map">' +
          '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg><span>2D</span>' +
        '</button>' +
        '<div class="v3pill v3info" id="v3-info">' +
          '<strong id="v3-hole">Hole 1</strong><span id="v3-sub">Par 4 · 340 m</span>' +
        '</div>' +
        '<button type="button" class="v3pill v3fly" id="v3-fly" aria-label="Replay tee-to-green flyover">' +
          '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5.5v13l11-6.5z"/></svg><span>Flyover</span>' +
        '</button>' +
      '</div>' +
      '<div class="v3hint" id="v3-hint">Drag to orbit · Pinch to zoom</div>';
    document.body.appendChild(root);
    return root;
  }

  /* ---------- Texture builder: crops hole corridor from MOS.cv + procedural fallback underneath ---------- */
  function buildAerialTextureCanvas(ctxData, bounds, skipAerial) {
    const { C, MOS, frame, xy2ll, mercXY } = ctxData;
    const { u0, u1, v0, v1 } = bounds;
    const SIZE = (window.innerWidth <= 500 || window.innerHeight <= 500) ? 1024 : 1536;
    const cv = document.createElement('canvas');
    cv.width = SIZE;
    cv.height = SIZE;
    const g = cv.getContext('2d');

    // 1. Rich procedural turf base underneath (guarantees gorgeous 3D even offline / while tiles load)
    g.fillStyle = '#2c4a2e';
    g.fillRect(0, 0, SIZE, SIZE);

    const toPx = (x, y) => {
      const [u, v] = frame.toUV(x, y);
      return [((u - u0) / (u1 - u0)) * SIZE, ((v - v0) / (v1 - v0)) * SIZE];
    };
    const drawPolys = (list, fill, stroke, lw) => {
      if (!list) return;
      g.fillStyle = fill;
      if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 1; }
      for (const f of list) {
        if (!f || !f.rings) continue;
        g.beginPath();
        for (const r of f.rings) {
          for (let i = 0; i < r.length; i++) {
            const [px, py] = toPx(r[i][0], r[i][1]);
            if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
          }
          g.closePath();
        }
        g.fill('evenodd');
        if (stroke) g.stroke();
      }
    };
    const F = (C && C.features) || {};
    drawPolys(F.woods, '#1e3522');
    drawPolys(F.fairway, '#4e7d3b', '#3d662d', 1);
    drawPolys(F.tee, '#5a8f42');
    drawPolys(F.green, '#67a648', '#4f8536', 1.5);
    drawPolys(F.bunker, '#d8c593', '#b8a26e', 1);
    drawPolys(F.water, '#2b617d', '#1e4860', 1);

    // 2. Drape crisp LINZ / USGS aerial mosaic on top using exact affine transform from 3 UV corners
    if (!skipAerial && MOS && MOS.cv && MOS.n > 0) {
      const n = Math.pow(2, MOS.z);
      const mw = MOS.cv.width, mh = MOS.cv.height;
      const uvToMosPx = (u, v) => {
        const [x, y] = frame.toXY(u, v);
        const [la, lo] = xy2ll(x, y);
        const [mx, my] = mercXY(la, lo);
        return [(mx * n - MOS.tx0) * 256, (my * n - MOS.ty0) * 256];
      };
      // Compute affine mapping: canvas(px, py) -> mos(sx, sy), then invert to draw MOS.cv into cv
      const p00 = uvToMosPx(u0, v0);
      const p10 = uvToMosPx(u1, v0);
      const p01 = uvToMosPx(u0, v1);
      // Forward: mos = p00 + (px/SIZE)*(p10 - p00) + (py/SIZE)*(p01 - p00)
      const a = (p10[0] - p00[0]) / SIZE, c = (p01[0] - p00[0]) / SIZE;
      const b = (p10[1] - p00[1]) / SIZE, d = (p01[1] - p00[1]) / SIZE;
      const det = a * d - b * c;
      if (Math.abs(det) > 1e-8) {
        const ia = d / det, ib = -b / det, ic = -c / det, id = a / det;
        const ie = -(ia * p00[0] + ic * p00[1]);
        const if_ = -(ib * p00[0] + id * p00[1]);
        g.save();
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.setTransform(ia, ib, ic, id, ie, if_);
        g.drawImage(MOS.cv, 0, 0, mw, mh);
        g.restore();
      }
    }
    return cv;
  }

  function uploadTexture(gl, tex, canvas, fallbackFn) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas); }
    catch (e) { if (fallbackFn) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fallbackFn()); else throw e; }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.generateMipmap(gl.TEXTURE_2D);
    const ext = gl.getExtension('EXT_texture_filter_anisotropic') ||
                gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
    if (ext) {
      const maxAniso = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 4;
      gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, maxAniso));
    }
  }

  /* ---------- Build terrain mesh ---------- */
  function buildTerrain(gl, ctxData, bounds, zRef) {
    const { frame, getZ } = ctxData;
    const { u0, u1, v0, v1 } = bounds;
    const spanU = u1 - u0, spanV = v1 - v0;
    // Target ~2.8 m spacing, capped safely under 60,000 verts (WebGL1 UNSIGNED_SHORT max = 65535)
    let nx = clamp(Math.round(spanU / 2.6), 48, 120);
    let ny = clamp(Math.round(spanV / 2.6), 64, 180);
    while ((nx + 1) * (ny + 1) > 58000) { nx = Math.floor(nx * 0.9); ny = Math.floor(ny * 0.9); }

    const du = spanU / nx, dv = spanV / ny;
    const stride = 9; // pos(3) + norm(3) + uv(2) + edge(1)
    const verts = new Float32Array((nx + 1) * (ny + 1) * stride);
    const heights = new Float32Array((nx + 1) * (ny + 1));

    for (let j = 0; j <= ny; j++) {
      const v = v0 + j * dv;
      for (let i = 0; i <= nx; i++) {
        const u = u0 + i * du;
        const [x, y] = frame.toXY(u, v);
        heights[j * (nx + 1) + i] = (getZ(x, y) - zRef) * VERT_EXAG;
      }
    }

    let k = 0;
    for (let j = 0; j <= ny; j++) {
      const v = v0 + j * dv;
      const tv = j / ny;
      const edgeV = Math.min(tv, 1 - tv) * 2;
      for (let i = 0; i <= nx; i++) {
        const u = u0 + i * du;
        const tu = i / nx;
        const edgeU = Math.min(tu, 1 - tu) * 2;
        const wy = heights[j * (nx + 1) + i];

        // Smooth central-difference normal in (wx=u, wy=elev, wz=-v) space
        const iL = Math.max(0, i - 1), iR = Math.min(nx, i + 1);
        const jD = Math.max(0, j - 1), jU = Math.min(ny, j + 1);
        const dhdu = (heights[j * (nx + 1) + iR] - heights[j * (nx + 1) + iL]) / ((iR - iL) * du || 1);
        const dhdv = (heights[jU * (nx + 1) + i] - heights[jD * (nx + 1) + i]) / ((jU - jD) * dv || 1);
        // Surface tangent along +u is (1, dhdu, 0), along +v is (0, dhdv, -1)
        // Normal = cross(t_u, t_v) = (-dhdu, 1, dhdv) -> Wait: (1,dhdu,0) x (0,dhdv,-1) = (-dhdu, 1, dhdv)
        let nrmX = -dhdu, nrmY = 1, nrmZ = dhdv;
        const nl = Math.hypot(nrmX, nrmY, nrmZ) || 1;
        nrmX /= nl; nrmY /= nl; nrmZ /= nl;

        verts[k++] = u;
        verts[k++] = wy;
        verts[k++] = -v;
        verts[k++] = nrmX;
        verts[k++] = nrmY;
        verts[k++] = nrmZ;
        verts[k++] = tu;
        verts[k++] = tv;
        verts[k++] = Math.min(edgeU, edgeV);
      }
    }

    const indices = new Uint16Array(nx * ny * 6);
    let m = 0;
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i;
        const b = a + 1;
        const c = a + (nx + 1);
        const d = c + 1;
        indices[m++] = a; indices[m++] = b; indices[m++] = c;
        indices[m++] = b; indices[m++] = d; indices[m++] = c;
      }
    }

    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    return { vbo, ibo, count: indices.length };
  }

  /* ---------- Build batched LiDAR 3D trees ---------- */
  function buildTrees(gl, ctxData, bounds, zRef) {
    const { allTrees, trees, frame, getZ, inZone, hole } = ctxData;
    const zones = (allTrees && allTrees.length) ? allTrees : (trees || []);
    if (!zones.length) return null;

    const { u0, u1, v0, v1 } = bounds;
    const pad = 26;
    const rand = mulberry32((hole.ref || 1) * 7919 + 1337);
    const placements = [];

    for (const z of zones) {
      if (!z || z.h < 3.5) continue;
      const [cu, cv] = frame.toUV(z.c[0], z.c[1]);
      const radEst = Math.sqrt((z.a || 20) / PI);
      if (cu + radEst < u0 + pad || cu - radEst > u1 - pad || cv + radEst < v0 + pad || cv - radEst > v1 - pad) continue;

      if (z.a <= 95) {
        placements.push({ x: z.c[0], y: z.c[1], h: z.h, r: clamp(radEst, 2.2, 5.4), seed: rand() });
      } else {
        // Scatter natural individual trees inside multi-tree canopy polygons
        const step = clamp(Math.sqrt(z.a / 14), 6.5, 11.5);
        const [bx0, bx1, by0, by1] = z.bb;
        let added = 0;
        for (let gx = bx0 + step * 0.4; gx <= bx1 - step * 0.3 && added < 18; gx += step) {
          for (let gy = by0 + step * 0.4; gy <= by1 - step * 0.3 && added < 18; gy += step) {
            const jx = gx + (rand() - 0.5) * step * 0.65;
            const jy = gy + (rand() - 0.5) * step * 0.65;
            if (!inZone(z, jx, jy)) continue;
            const [tu, tv] = frame.toUV(jx, jy);
            if (tu < u0 + pad || tu > u1 - pad || tv < v0 + pad || tv > v1 - pad) continue;
            placements.push({
              x: jx, y: jy,
              h: z.h * (0.78 + rand() * 0.28),
              r: clamp(step * (0.44 + rand() * 0.18), 2.8, 5.8),
              seed: rand()
            });
            added++;
          }
        }
        if (added === 0 && cu >= u0 + pad && cu <= u1 - pad && cv >= v0 + pad && cv <= v1 - pad) {
          placements.push({ x: z.c[0], y: z.c[1], h: z.h, r: clamp(radEst * 0.65, 3.0, 5.8), seed: rand() });
        }
      }
      if (placements.length >= 340) break;
    }

    if (!placements.length) return null;

    const mb = makeMeshBuilder();
    const shadowMb = makeMeshBuilder();
    const palettes = [
      [[0.11, 0.24, 0.13], [0.22, 0.40, 0.20]], // deep NZ pine
      [[0.13, 0.28, 0.14], [0.26, 0.46, 0.21]], // sunlit cypress
      [[0.15, 0.26, 0.13], [0.29, 0.43, 0.19]], // warm olive canopy
      [[0.10, 0.22, 0.14], [0.19, 0.36, 0.22]]  // cool coastal evergreen
    ];

    for (const t of placements) {
      if (mb.count() > 56000) break;
      const [u, v] = frame.toUV(t.x, t.y);
      const baseY = (getZ(t.x, t.y) - zRef) * VERT_EXAG;
      const h = t.h * 1.25;
      const r = clamp(t.r * 1.28, 3.2, 7.2);
      const pal = palettes[Math.floor(t.seed * palettes.length) % palettes.length];
      const dark = pal[0], light = pal[1];
      const trunkH = Math.min(h * 0.24, 4.5);

      // Soft ground shadow disc (separate alpha pass)
      shadowMb.addDisc(u + r * 0.22, baseY + 0.14, -v - r * 0.15, 0, r * 1.12, 8, [0.03, 0.06, 0.04], [0.03, 0.06, 0.04], 0.32, 0.0);

      // Trunk
      mb.addCone(u, baseY - 0.5, -v, r * 0.13, r * 0.08, trunkH + 0.6, 5, [0.24, 0.17, 0.11], [0.30, 0.21, 0.14]);

      // Stylised organic canopy (fuller natural NZ pine & broadleaf proportions)
      const isConifer = t.seed > 0.52;
      if (isConifer) {
        mb.addCone(u, baseY + trunkH * 0.85, -v, r * 1.05, r * 0.30, h * 0.44, 7, dark, light);
        mb.addCone(u, baseY + trunkH * 0.85 + h * 0.30, -v, r * 0.78, 0.08, h * 0.46, 7, dark, [light[0] * 1.12, light[1] * 1.12, light[2] * 1.05]);
      } else {
        // Broadleaf / deciduous lush rounded crown
        mb.addCone(u, baseY + trunkH * 0.75, -v, r * 0.72, r * 1.12, h * 0.34, 8, dark, light);
        mb.addCone(u, baseY + trunkH * 0.75 + h * 0.34, -v, r * 1.12, r * 0.45, h * 0.36, 8, light, [light[0] * 1.14, light[1] * 1.14, light[2] * 1.06]);
        mb.addCone(u, baseY + trunkH * 0.75 + h * 0.70, -v, r * 0.45, 0.08, h * 0.14, 8, light, [light[0] * 1.18, light[1] * 1.18, light[2] * 1.08]);
      }
    }

    return {
      solid: uploadSolidMesh(gl, mb),
      shadows: uploadSolidMesh(gl, shadowMb)
    };
  }

  /* ---------- Build markers (tee ball, target ring, flagstick & pin) + 3D shot trajectory arc ---------- */
  function buildOverlayMeshes(gl, ctxData, zRef) {
    const { calc, frame, getZ, ballH } = ctxData;
    const solidMb = makeMeshBuilder();
    const unlitMb = makeMeshBuilder();

    const to3D = (pt, extraY = 0) => {
      const [u, v] = frame.toUV(pt[0], pt[1]);
      const y = (getZ(pt[0], pt[1]) - zRef) * VERT_EXAG + extraY;
      return [u, y, -v];
    };

    // 1. Tee / Ball marker at calc.B
    if (calc && calc.B) {
      const [bx, by, bz] = to3D(calc.B, 0);
      unlitMb.addDisc(bx, by + 0.18, bz, 0.9, 1.85, 18, [1, 1, 1], [0.96, 0.82, 0.42], 0.92, 0.65);
      // Crisp white golf ball sphere approximation (2 cones joined)
      solidMb.addCone(bx, by + 0.25, bz, 0.05, 0.95, 0.75, 10, [0.85, 0.88, 0.92], [1, 1, 1]);
      solidMb.addCone(bx, by + 1.0,  bz, 0.95, 0.05, 0.75, 10, [1, 1, 1], [1, 1, 1]);
    }

    // 2. Target / Landing ring at calc.L
    if (calc && calc.L) {
      const [lx, ly, lz] = to3D(calc.L, 0);
      unlitMb.addDisc(lx, ly + 0.22, lz, 0.0, 2.2, 22, [0.96, 0.78, 0.30], [0.96, 0.78, 0.30], 0.28, 0.08);
      unlitMb.addDisc(lx, ly + 0.25, lz, 2.0, 2.8, 24, [0.98, 0.84, 0.38], [0.98, 0.84, 0.38], 0.95, 0.95);
      unlitMb.addDisc(lx, ly + 0.26, lz, 0.0, 0.75, 14, [1, 1, 1], [1, 1, 1], 0.95, 0.95);
    }

    // 3. Flagstick & red/gold pennant at calc.pinPt (or hole.gc)
    const pin = (calc && calc.pinPt) || (ctxData.hole && ctxData.hole.gc);
    if (pin) {
      const [px, py, pz] = to3D(pin, 0);
      const poleH = 8.5; // scaled for clear visibility from tee-to-green overview
      unlitMb.addDisc(px, py + 0.20, pz, 0.0, 1.35, 16, [1, 1, 1], [1, 1, 1], 0.9, 0.85);
      unlitMb.addDisc(px, py + 0.22, pz, 0.0, 0.55, 12, [0.12, 0.14, 0.16], [0.12, 0.14, 0.16], 1, 1);
      // White flagstick
      solidMb.addCone(px, py + 0.15, pz, 0.16, 0.12, poleH, 6, [0.95, 0.96, 0.98], [1, 1, 1]);
      // Crisp red pennant flag (double-sided triangle)
      const fTop = py + poleH, fBot = py + poleH - 2.3, fMid = py + poleH - 1.15;
      const fLen = 3.8;
      const v0 = unlitMb.addVert(px, fTop, pz, 0, 1, 0, 0.95, 0.24, 0.22, 1);
      const v1 = unlitMb.addVert(px, fBot, pz, 0, 1, 0, 0.82, 0.15, 0.16, 1);
      const v2 = unlitMb.addVert(px + fLen, fMid, pz - 0.6, 0, 1, 0, 1.0, 0.34, 0.28, 1);
      unlitMb.addTri(v0, v1, v2);
      unlitMb.addTri(v0, v2, v1);
    }

    // 4. Sleek glowing 3D Shot Trajectory Arc from calc.B -> calc.L
    if (calc && calc.B && calc.L && calc.dist >= 15) {
      const B = calc.B, L = calc.L, dist = calc.dist;
      const zB = getZ(B[0], B[1]), zL = getZ(L[0], L[1]), dz = zL - zB;
      const tough = calc.tree && calc.tree.kind === 'tough';
      const tight = calc.tree && calc.tree.kind === 'tight';
      const N = 48;
      const arcPts = [];
      const gndPts = [];

      // Subtle lateral curve matching aimBias / shot shape if present
      const [bu, bv] = frame.toUV(B[0], B[1]);
      const [lu, lv] = frame.toUV(L[0], L[1]);
      const curveLat = calc.biasAim ? -clamp(calc.biasAim * 0.55, -14, 14) : 0;

      for (let i = 0; i <= N; i++) {
        const t = i / N;
        const s = t * dist;
        const bow = 4 * t * (1 - t) * curveLat;
        const u = lerp(bu, lu, t) + bow;
        const v = lerp(bv, lv, t);
        const [wx, wy2] = frame.toXY(u, v);
        const gndZ = getZ(wx, wy2);
        // Use exact physics ballH(s) if available, otherwise clean realistic parabola
        const hBall = ballH ? ballH(s) : (Math.min(34, dist * 0.14) * 4 * t * (1 - t));
        const yArc = ((zB + dz * t + hBall) - zRef) * VERT_EXAG;
        const yGnd = (gndZ - zRef) * VERT_EXAG + 0.22;
        arcPts.push({ x: u, y: Math.max(yArc, yGnd + 0.15), z: -v, t });
        gndPts.push({ x: u, y: yGnd, z: -v, t });
      }

      // Ground projection line (subtle translucent white/gold)
      unlitMb.addRibbon(gndPts, 0.35, t => [1.0, 0.96, 0.85, 0.28 * Math.sin(t * PI)]);

      // Main glowing trajectory ribbon
      const baseCol = tough ? [1.0, 0.42, 0.28] : tight ? [1.0, 0.72, 0.22] : [0.98, 0.82, 0.32];
      const peakCol = tough ? [1.0, 0.76, 0.62] : [1.0, 0.98, 0.86];
      unlitMb.addRibbon(arcPts, t => 0.42 + 0.28 * Math.sin(t * PI), t => {
        const glow = Math.sin(t * PI);
        return [
          lerp(baseCol[0], peakCol[0], glow * 0.65),
          lerp(baseCol[1], peakCol[1], glow * 0.65),
          lerp(baseCol[2], peakCol[2], glow * 0.65),
          0.95
        ];
      });

      // Soft outer halo ribbon
      unlitMb.addRibbon(arcPts, t => 1.05 + 0.5 * Math.sin(t * PI), t => [
        baseCol[0], baseCol[1], baseCol[2], 0.22 * Math.sin(t * PI)
      ]);
    }

    return {
      solid: uploadSolidMesh(gl, solidMb),
      unlit: uploadSolidMesh(gl, unlitMb)
    };
  }

  function uploadSolidMesh(gl, mb) {
    if (!mb.idx.length) return null;
    const n = mb.pos.length / 3;
    const data = new Float32Array(n * 10); // pos(3) + norm(3) + col(4)
    for (let i = 0; i < n; i++) {
      const o = i * 10;
      data[o]     = mb.pos[i * 3];
      data[o + 1] = mb.pos[i * 3 + 1];
      data[o + 2] = mb.pos[i * 3 + 2];
      data[o + 3] = mb.norm[i * 3];
      data[o + 4] = mb.norm[i * 3 + 1];
      data[o + 5] = mb.norm[i * 3 + 2];
      data[o + 6] = mb.col[i * 4];
      data[o + 7] = mb.col[i * 4 + 1];
      data[o + 8] = mb.col[i * 4 + 2];
      data[o + 9] = mb.col[i * 4 + 3];
    }
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mb.idx), gl.STATIC_DRAW);
    return { vbo, ibo, count: mb.idx.length };
  }

  /* ---------- Compute corridor bounds & flyover keyframes ---------- */
  function computeBounds(ctxData) {
    const { hole, calc, frame } = ctxData;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    const add = p => {
      if (!p) return;
      const [u, v] = frame.toUV(p[0], p[1]);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    };
    for (const p of hole.line) add(p);
    if (hole.gr && hole.gr[0]) for (const p of hole.gr[0]) add(p);
    if (calc) { add(calc.B); add(calc.L); add(calc.pinPt); }
    const padU = 105, padVBack = 80, padVFront = 115;
    return {
      u0: u0 - padU, u1: u1 + padU,
      v0: v0 - padVBack, v1: v1 + padVFront,
      holeU0: u0, holeU1: u1, holeV0: v0, holeV1: v1
    };
  }

  /* ---------- Open / Close / Render loop ---------- */
  function open(ctxData) {
    close();
    const root = ensureDOM();
    root.hidden = false;

    const oldCv = document.getElementById('cv3d');
    if (oldCv) oldCv.remove();
    const cv = document.createElement('canvas');
    cv.id = 'cv3d';
    root.insertBefore(cv, root.firstChild);
    const gl = cv.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'high-performance' }) ||
               cv.getContext('experimental-webgl', { antialias: true, alpha: false });
    if (!gl) {
      root.hidden = true;
      return false;
    }

    // Populate clean top HUD pill
    const h = ctxData.hole, c = ctxData.calc;
    const holeEl = document.getElementById('v3-hole');
    const subEl = document.getElementById('v3-sub');
    const hintEl = document.getElementById('v3-hint');
    if (holeEl) holeEl.textContent = 'Hole ' + h.ref;
    if (subEl) {
      const distTxt = c ? ctxData.fmt(ctxData.dU(c.dist)) + ' ' + ctxData.dUnit() : '';
      const dz = c ? Math.round(c.dz) : 0;
      const elevTxt = dz ? (dz > 0 ? ' · ↑' + dz + 'm' : ' · ↓' + Math.abs(dz) + 'm') : '';
      subEl.textContent = 'Par ' + h.par + (distTxt ? ' · ' + distTxt : '') + elevTxt;
    }
    if (hintEl) {
      hintEl.textContent = 'Tee-to-green flyover';
      hintEl.classList.remove('fade');
    }

    // Compile shader programs
    const skyProg = createProgram(gl, SKY_VS, SKY_FS);
    const terProg = createProgram(gl, TERRAIN_VS, TERRAIN_FS);
    const solProg = createProgram(gl, SOLID_VS, SOLID_FS);
    if (!skyProg || !terProg || !solProg) {
      root.hidden = true;
      return false;
    }

    // Sky quad VBO
    const skyVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, skyVbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    // Reference elevation at tee
    const zRef = ctxData.getZ(h.tee[0], h.tee[1]);
    const bounds = computeBounds(ctxData);
    const holeLen = Math.max(80, bounds.holeV1 - bounds.holeV0);
    const midU = (bounds.holeU0 + bounds.holeU1) * 0.5;
    const midV = (bounds.holeV0 + bounds.holeV1) * 0.52;
    const [midX, midY] = ctxData.frame.toXY(midU, midV);
    const midElev = (ctxData.getZ(midX, midY) - zRef) * VERT_EXAG;

    const pinPt = (c && c.pinPt) || h.gc || h.line[h.line.length - 1];
    const [pinU, pinV] = ctxData.frame.toUV(pinPt[0], pinPt[1]);
    const pinElev = (ctxData.getZ(pinPt[0], pinPt[1]) - zRef) * VERT_EXAG;

    const [teeU, teeV] = ctxData.frame.toUV(h.tee[0], h.tee[1]);

    // Build meshes & texture
    const terrain = buildTerrain(gl, ctxData, bounds, zRef);
    const trees = buildTrees(gl, ctxData, bounds, zRef);
    const overlays = buildOverlayMeshes(gl, ctxData, zRef);

    const tex = gl.createTexture();
    const texCanvas = buildAerialTextureCanvas(ctxData, bounds);
    uploadTexture(gl, tex, texCanvas, () => buildAerialTextureCanvas(ctxData, bounds, true));
    let lastMosN = ctxData.MOS ? ctxData.MOS.n : 0;

    // Camera state (target + spherical orbit)
    // Rest / settled hero framing: elevated 3/4 view behind & slightly right of tee looking down the hole
    const restCam = {
      tx: midU,
      ty: midElev + 2,
      tz: -(bounds.holeV0 + holeLen * 0.46),
      yaw: 0.18,
      pitch: 0.44,
      dist: clamp(holeLen * 1.02, 148, 390)
    };
    // Flyover start: dramatic behind-the-tee perspective looking down the fairway
    const flyStart = {
      tx: lerp(teeU, midU, 0.35),
      ty: 6,
      tz: -(teeV + holeLen * 0.28),
      yaw: -0.06,
      pitch: 0.26,
      dist: clamp(holeLen * 0.48, 85, 175)
    };
    // Flyover mid: gliding over landing zone toward green
    const flyMid = {
      tx: lerp(midU, pinU, 0.45),
      ty: lerp(midElev, pinElev, 0.5) + 5,
      tz: -lerp(midV, pinV, 0.42),
      yaw: 0.14,
      pitch: 0.36,
      dist: clamp(holeLen * 0.62, 100, 210)
    };

    const cam = { ...flyStart };
    const goal = { ...restCam };
    let flyActive = true;
    let flyT0 = performance.now();
    const FLY_DUR = 3500;
    let hintTimer = null;

    function startFlyover() {
      flyActive = true;
      flyT0 = performance.now();
      Object.assign(cam, flyStart);
      if (hintEl) {
        hintEl.textContent = 'Tee-to-green flyover';
        hintEl.classList.remove('fade');
      }
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => {
        if (!S3) return;
        if (hintEl) {
          hintEl.textContent = 'Drag to orbit · Pinch to zoom';
          setTimeout(() => { if (hintEl) hintEl.classList.add('fade'); }, 2200);
        }
      }, FLY_DUR + 150);
    }

    function cancelFlyover() {
      if (!flyActive) return;
      flyActive = false;
      Object.assign(goal, cam);
      clearTimeout(hintTimer);
      if (hintEl) {
        hintEl.textContent = 'Drag to orbit · Pinch to zoom';
        hintTimer = setTimeout(() => { if (hintEl) hintEl.classList.add('fade'); }, 1800);
      }
    }

    // Resize handling
    let W = 1, H = 1;
    function resize() {
      const r = root.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = Math.max(1, Math.round(r.width * dpr));
      H = Math.max(1, Math.round(r.height * dpr));
      cv.width = W;
      cv.height = H;
      gl.viewport(0, 0, W, H);
      requestRender();
    }
    let rafId = 0, texTimer = 0;
    function requestRender() {
      if (!S3 || rafId) return;
      lastTime = performance.now();
      rafId = requestAnimationFrame(frameStep);
    }
    resize();

    /* ---------- Touch & Mouse Orbit / Pinch / Pan controls ---------- */
    const ptrs = new Map();
    let prevDist = 0, prevMid = null, prevOne = null, panMode = false;

    function panBy(dxPx, dyPx) {
      const scale = goal.dist * 0.0018;
      const cy = Math.cos(goal.yaw), sy = Math.sin(goal.yaw);
      // Screen right is (cy, 0, -sy), screen forward on ground is (-sy, 0, -cy)
      goal.tx += (-dxPx * cy + dyPx * sy) * scale;
      goal.tz += (dxPx * sy + dyPx * cy) * scale;
      goal.tx = clamp(goal.tx, bounds.u0 + 25, bounds.u1 - 25);
      goal.tz = clamp(goal.tz, -bounds.v1 + 25, -bounds.v0 - 25);
    }

    function onPointerDown(e) {
      if (e.target !== cv) return;
      cancelFlyover();
      cv.setPointerCapture && cv.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      panMode = e.button === 2 || e.shiftKey;
      if (ptrs.size === 1) {
        prevOne = { x: e.clientX, y: e.clientY };
      } else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        prevDist = Math.hypot(b.x - a.x, b.y - a.y);
        prevMid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
      }
      requestRender();
    }
    function onPointerMove(e) {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 1 && prevOne) {
        const dx = e.clientX - prevOne.x, dy = e.clientY - prevOne.y;
        prevOne = { x: e.clientX, y: e.clientY };
        if (panMode) {
          panBy(dx, dy);
        } else {
          goal.yaw -= dx * 0.0065;
          goal.pitch = clamp(goal.pitch + dy * 0.0055, 0.14, 1.36);
        }
      } else if (ptrs.size >= 2) {
        const [a, b] = [...ptrs.values()];
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
        if (prevDist > 10 && d > 10) {
          goal.dist = clamp(goal.dist * (prevDist / d), 30, 480);
        }
        if (prevMid) {
          panBy(mid.x - prevMid.x, mid.y - prevMid.y);
        }
        prevDist = d;
        prevMid = mid;
      }
      requestRender();
    }
    function onPointerUp(e) {
      ptrs.delete(e.pointerId);
      if (ptrs.size === 1) {
        const [p] = [...ptrs.values()];
        prevOne = { x: p.x, y: p.y };
        prevDist = 0; prevMid = null;
      } else if (ptrs.size === 0) {
        prevOne = null; prevDist = 0; prevMid = null;
      }
    }
    function onWheel(e) {
      e.preventDefault();
      cancelFlyover();
      const factor = Math.exp(e.deltaY * 0.0012);
      goal.dist = clamp(goal.dist * factor, 30, 480);
      requestRender();
    }
    function onContextMenu(e) { e.preventDefault(); }
    function onKeyDown(e) { if (e.key === 'Escape') close(); }

    const exitBtn = document.getElementById('v3-exit');
    const flyBtn = document.getElementById('v3-fly');
    const onExitClick = () => close();
    const onFlyClick = () => { startFlyover(); requestRender(); };

    cv.addEventListener('pointerdown', onPointerDown);
    cv.addEventListener('pointermove', onPointerMove);
    cv.addEventListener('pointerup', onPointerUp);
    cv.addEventListener('pointercancel', onPointerUp);
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKeyDown);
    if (exitBtn) exitBtn.addEventListener('click', onExitClick);
    if (flyBtn) flyBtn.addEventListener('click', onFlyClick);

    // Pre-fetch attribute/uniform locations
    const locSky = {
      aPos: gl.getAttribLocation(skyProg, 'aPos'),
      uHorizon: gl.getUniformLocation(skyProg, 'uHorizon')
    };
    const locTer = {
      aPos: gl.getAttribLocation(terProg, 'aPos'),
      aNorm: gl.getAttribLocation(terProg, 'aNorm'),
      aUv: gl.getAttribLocation(terProg, 'aUv'),
      aEdge: gl.getAttribLocation(terProg, 'aEdge'),
      uMVP: gl.getUniformLocation(terProg, 'uMVP'),
      uCamPos: gl.getUniformLocation(terProg, 'uCamPos'),
      uTex: gl.getUniformLocation(terProg, 'uTex'),
      uSunDir: gl.getUniformLocation(terProg, 'uSunDir'),
      uFogCol: gl.getUniformLocation(terProg, 'uFogCol'),
      uFogStart: gl.getUniformLocation(terProg, 'uFogStart'),
      uFogEnd: gl.getUniformLocation(terProg, 'uFogEnd')
    };
    const locSol = {
      aPos: gl.getAttribLocation(solProg, 'aPos'),
      aNorm: gl.getAttribLocation(solProg, 'aNorm'),
      aCol: gl.getAttribLocation(solProg, 'aCol'),
      uMVP: gl.getUniformLocation(solProg, 'uMVP'),
      uCamPos: gl.getUniformLocation(solProg, 'uCamPos'),
      uSunDir: gl.getUniformLocation(solProg, 'uSunDir'),
      uFogCol: gl.getUniformLocation(solProg, 'uFogCol'),
      uFogStart: gl.getUniformLocation(solProg, 'uFogStart'),
      uFogEnd: gl.getUniformLocation(solProg, 'uFogEnd'),
      uUnlit: gl.getUniformLocation(solProg, 'uUnlit')
    };

    const sunDir = [0.46, 0.74, 0.49];
    const sl = Math.hypot(...sunDir); sunDir[0] /= sl; sunDir[1] /= sl; sunDir[2] /= sl;
    const fogCol = [0.78, 0.87, 0.94];

    function drawSolid(mesh, mvp, eye, unlit, blend, depthWrite) {
      if (!mesh) return;
      gl.useProgram(solProg);
      gl.uniformMatrix4fv(locSol.uMVP, false, mvp);
      gl.uniform3fv(locSol.uCamPos, eye);
      gl.uniform3fv(locSol.uSunDir, sunDir);
      gl.uniform3fv(locSol.uFogCol, fogCol);
      gl.uniform1f(locSol.uFogStart, 180.0);
      gl.uniform1f(locSol.uFogEnd, 620.0);
      gl.uniform1f(locSol.uUnlit, unlit ? 1.0 : 0.0);

      if (blend) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); }
      else { gl.disable(gl.BLEND); }
      gl.depthMask(depthWrite !== false);

      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
      const stride = 40;
      gl.enableVertexAttribArray(locSol.aPos);
      gl.vertexAttribPointer(locSol.aPos, 3, gl.FLOAT, false, stride, 0);
      gl.enableVertexAttribArray(locSol.aNorm);
      gl.vertexAttribPointer(locSol.aNorm, 3, gl.FLOAT, false, stride, 12);
      gl.enableVertexAttribArray(locSol.aCol);
      gl.vertexAttribPointer(locSol.aCol, 4, gl.FLOAT, false, stride, 24);

      gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);

      gl.disableVertexAttribArray(locSol.aPos);
      gl.disableVertexAttribArray(locSol.aNorm);
      gl.disableVertexAttribArray(locSol.aCol);
      gl.depthMask(true);
    }

    let lastTime = performance.now();

    // Lightweight background check for newly-loaded aerial tiles (stops once mosaic is complete)
    if (ctxData.mosPaint && ctxData.MOS) {
      texTimer = setInterval(() => {
        if (!S3) { clearInterval(texTimer); texTimer = 0; return; }
        ctxData.mosPaint();
        if (ctxData.MOS.n > lastMosN) {
          lastMosN = ctxData.MOS.n;
          const updated = buildAerialTextureCanvas(ctxData, bounds);
          uploadTexture(gl, tex, updated, () => buildAerialTextureCanvas(ctxData, bounds, true));
          requestRender();
        }
        if (ctxData.MOS.list && ctxData.MOS.n >= ctxData.MOS.list.length) {
          clearInterval(texTimer); texTimer = 0;
        }
      }, 1200);
    }

    function frameStep(now) {
      rafId = 0;
      if (!S3) return;
      const dt = Math.min(0.05, (now - lastTime) * 0.001);
      lastTime = now;

      if (flyActive) {
        const raw = (now - flyT0) / FLY_DUR;
        if (raw >= 1) {
          flyActive = false;
          Object.assign(cam, restCam);
          Object.assign(goal, restCam);
        } else {
          const t = easeInOut(raw);
          // Smooth quadratic Bezier camera path: flyStart -> flyMid -> restCam
          const omt = 1 - t;
          const w0 = omt * omt, w1 = 2 * omt * t, w2 = t * t;
          cam.tx    = w0 * flyStart.tx    + w1 * flyMid.tx    + w2 * restCam.tx;
          cam.ty    = w0 * flyStart.ty    + w1 * flyMid.ty    + w2 * restCam.ty;
          cam.tz    = w0 * flyStart.tz    + w1 * flyMid.tz    + w2 * restCam.tz;
          cam.yaw   = w0 * flyStart.yaw   + w1 * flyMid.yaw   + w2 * restCam.yaw;
          cam.pitch = w0 * flyStart.pitch + w1 * flyMid.pitch + w2 * restCam.pitch;
          cam.dist  = w0 * flyStart.dist  + w1 * flyMid.dist  + w2 * restCam.dist;
        }
      } else {
        const k = 1 - Math.exp(-12 * dt);
        cam.tx    = lerp(cam.tx,    goal.tx,    k);
        cam.ty    = lerp(cam.ty,    goal.ty,    k);
        cam.tz    = lerp(cam.tz,    goal.tz,    k);
        cam.yaw   = lerp(cam.yaw,   goal.yaw,   k);
        cam.pitch = lerp(cam.pitch, goal.pitch, k);
        cam.dist  = lerp(cam.dist,  goal.dist,  k);
      }

      // Compute camera eye from spherical orbit
      const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      const cy = Math.cos(cam.yaw),   sy = Math.sin(cam.yaw);
      const eye = [
        cam.tx + cam.dist * cp * sy,
        cam.ty + cam.dist * sp,
        cam.tz + cam.dist * cp * cy
      ];
      const ctr = [cam.tx, cam.ty, cam.tz];

      const proj = mat4Perspective(46 * PI / 180, W / H, 1.5, 1600);
      const viewM = mat4LookAt(eye, ctr, [0, 1, 0]);
      const mvp = mat4Mul(proj, viewM);

      gl.clearColor(fogCol[0], fogCol[1], fogCol[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      // 1. Sky gradient dome
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      gl.disable(gl.BLEND);
      gl.useProgram(skyProg);
      const horizonY = clamp(0.5 + Math.tan(cam.pitch) / (2 * Math.tan(23 * PI / 180)) * 0.42, 0.52, 0.84);
      gl.uniform1f(locSky.uHorizon, horizonY);
      gl.bindBuffer(gl.ARRAY_BUFFER, skyVbo);
      gl.enableVertexAttribArray(locSky.aPos);
      gl.vertexAttribPointer(locSky.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disableVertexAttribArray(locSky.aPos);

      // 2. LiDAR Terrain with draped aerials & hillshade relief
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.useProgram(terProg);
      gl.uniformMatrix4fv(locTer.uMVP, false, mvp);
      gl.uniform3fv(locTer.uCamPos, eye);
      gl.uniform3fv(locTer.uSunDir, sunDir);
      gl.uniform3fv(locTer.uFogCol, fogCol);
      gl.uniform1f(locTer.uFogStart, 220.0);
      gl.uniform1f(locTer.uFogEnd, 680.0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(locTer.uTex, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, terrain.vbo);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, terrain.ibo);
      const tStride = 36;
      gl.enableVertexAttribArray(locTer.aPos);
      gl.vertexAttribPointer(locTer.aPos, 3, gl.FLOAT, false, tStride, 0);
      gl.enableVertexAttribArray(locTer.aNorm);
      gl.vertexAttribPointer(locTer.aNorm, 3, gl.FLOAT, false, tStride, 12);
      gl.enableVertexAttribArray(locTer.aUv);
      gl.vertexAttribPointer(locTer.aUv, 2, gl.FLOAT, false, tStride, 24);
      gl.enableVertexAttribArray(locTer.aEdge);
      gl.vertexAttribPointer(locTer.aEdge, 1, gl.FLOAT, false, tStride, 32);

      gl.drawElements(gl.TRIANGLES, terrain.count, gl.UNSIGNED_SHORT, 0);

      gl.disableVertexAttribArray(locTer.aPos);
      gl.disableVertexAttribArray(locTer.aNorm);
      gl.disableVertexAttribArray(locTer.aUv);
      gl.disableVertexAttribArray(locTer.aEdge);
      gl.disable(gl.CULL_FACE);

      // 3. Soft tree ground shadows
      if (trees && trees.shadows) drawSolid(trees.shadows, mvp, eye, true, true, false);

      // 4. Batched 3D LiDAR trees
      if (trees && trees.solid) drawSolid(trees.solid, mvp, eye, false, false, true);

      // 5. Solid markers (tee ball, flagstick)
      if (overlays && overlays.solid) drawSolid(overlays.solid, mvp, eye, false, false, true);

      // 6. Glowing shot trajectory arc, target ring & pennant flag
      if (overlays && overlays.unlit) drawSolid(overlays.unlit, mvp, eye, true, true, false);

      // Render-on-demand: only keep rAF ticking during flyover, active touch, or camera damping
      const moving = flyActive || ptrs.size > 0 ||
        Math.abs(cam.tx - goal.tx) > 1e-3 || Math.abs(cam.ty - goal.ty) > 1e-3 || Math.abs(cam.tz - goal.tz) > 1e-3 ||
        Math.abs(cam.yaw - goal.yaw) > 1e-4 || Math.abs(cam.pitch - goal.pitch) > 1e-4 || Math.abs(cam.dist - goal.dist) > 1e-2;
      if (moving) {
        rafId = requestAnimationFrame(frameStep);
      } else {
        Object.assign(cam, goal);
      }
    }

    S3 = {
      root, cv, gl,
      settleNow() {
        flyActive = false;
        Object.assign(cam, restCam);
        Object.assign(goal, restCam);
        requestRender();
      },
      cleanup() {
        cancelAnimationFrame(rafId);
        rafId = 0;
        clearInterval(texTimer);
        texTimer = 0;
        clearTimeout(hintTimer);
        cv.removeEventListener('pointerdown', onPointerDown);
        cv.removeEventListener('pointermove', onPointerMove);
        cv.removeEventListener('pointerup', onPointerUp);
        cv.removeEventListener('pointercancel', onPointerUp);
        cv.removeEventListener('wheel', onWheel);
        cv.removeEventListener('contextmenu', onContextMenu);
        window.removeEventListener('resize', resize);
        window.removeEventListener('keydown', onKeyDown);
        if (exitBtn) exitBtn.removeEventListener('click', onExitClick);
        if (flyBtn) flyBtn.removeEventListener('click', onFlyClick);
        try {
          gl.deleteBuffer(skyVbo);
          gl.deleteBuffer(terrain.vbo); gl.deleteBuffer(terrain.ibo);
          if (trees && trees.solid) { gl.deleteBuffer(trees.solid.vbo); gl.deleteBuffer(trees.solid.ibo); }
          if (trees && trees.shadows) { gl.deleteBuffer(trees.shadows.vbo); gl.deleteBuffer(trees.shadows.ibo); }
          if (overlays && overlays.solid) { gl.deleteBuffer(overlays.solid.vbo); gl.deleteBuffer(overlays.solid.ibo); }
          if (overlays && overlays.unlit) { gl.deleteBuffer(overlays.unlit.vbo); gl.deleteBuffer(overlays.unlit.ibo); }
          gl.deleteTexture(tex);
          gl.deleteProgram(skyProg);
          gl.deleteProgram(terProg);
          gl.deleteProgram(solProg);
          const lose = gl.getExtension('WEBGL_lose_context');
          if (lose) lose.loseContext();
        } catch (e) {}
        cv.width = 0;
        cv.height = 0;
        cv.remove();
        root.hidden = true;
        if (ctxData.onClose) ctxData.onClose();
      }
    };

    startFlyover();
    requestRender();
    return true;
  }

  function close() {
    if (!S3) return;
    const cur = S3;
    S3 = null;
    cur.cleanup();
  }

  window.Kaddify3D = {
    open,
    close,
    isOpen: () => !!S3,
    settleNow: () => { if (S3) S3.settleNow(); }
  };
})();
