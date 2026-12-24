/* ============================================================
   FLORIDA KIMONO CLUB — WINTER SNOW CAPS (winter.js)
   A plain-JavaScript port of React Bits' SnowCap: snow settles on
   the top edge of an element, brushes off under the pointer, and
   slowly builds back. No React needed — it only draws on a canvas.

   To add snow to an element, give it  data-snowcap  (and optionally
   data-snowcap-theme="dark" when it sits on a dark background).
   It runs only in winter months (WINTER_MONTHS below) and stays
   still for visitors who ask their device to reduce motion.
   ============================================================ */
(function () {
  'use strict';

  // 0 = January … 11 = December. Outside these months nothing runs.
  var WINTER_MONTHS = [11, 0, 1];
  if (WINTER_MONTHS.indexOf(new Date().getMonth()) === -1) return;
  if (typeof ResizeObserver === 'undefined' || typeof IntersectionObserver === 'undefined') return;

  var STEP = 2;
  var SIDE = 48;
  var RISE = 64;
  var FALL = 130;

  function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
  function smooth(edge0, edge1, value) {
    var t = clamp((value - edge0) / Math.max(1e-4, edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function hash(value) {
    var s = Math.sin(value * 127.1 + 311.7) * 43758.5453;
    return s - Math.floor(s);
  }
  function fade(hex, alpha) {
    var raw = hex.trim().replace('#', '');
    var full = raw.length === 3 ? raw.split('').map(function (c) { return c + c; }).join('') : raw;
    if (!/^[0-9a-f]{6}$/i.test(full)) return 'rgba(255, 255, 255, ' + alpha + ')';
    var v = parseInt(full, 16);
    return 'rgba(' + ((v >> 16) & 255) + ', ' + ((v >> 8) & 255) + ', ' + (v & 255) + ', ' + alpha + ')';
  }
  function noise(value) {
    var cell = Math.floor(value);
    var t = value - cell;
    var eased = t * t * (3 - 2 * t);
    return hash(cell) * (1 - eased) + hash(cell + 1) * eased;
  }

  // host holds the canvas. With data-snowcap="wrap" the host is a thin
  // wrapper and the snow sits on its first child — used for buttons whose
  // text the language toggle rewrites, which would wipe a canvas inside them.
  function snowCap(host, options) {
    var o = options || {};
    var target = host.getAttribute('data-snowcap') === 'wrap' && host.firstElementChild ? host.firstElementChild : host;
    var depth = o.depth != null ? o.depth : 11;
    var cover = o.cover != null ? o.cover : 1;
    var buildTime = o.buildTime != null ? o.buildTime : 7;
    var overhang = o.overhang != null ? o.overhang : 3;
    var lumpiness = o.lumpiness != null ? o.lumpiness : 0.5;
    var variation = o.variation != null ? o.variation : 1;
    var color = o.color || '#ffffff';
    var theme = o.theme || 'light';
    var flakes = o.flakes !== false;
    var trigger = o.trigger || 'hover';
    var gravity = o.gravity != null ? o.gravity : 1;
    var scatter = o.scatter != null ? o.scatter : 1;
    var reach = o.reach != null ? o.reach : 26;
    var radius = o.radius;

    var canvas = document.createElement('canvas');
    var context = canvas.getContext('2d');
    if (!context) return;
    canvas.setAttribute('aria-hidden', 'true');
    canvas.className = 'snowcap-canvas';
    canvas.style.cssText = 'position:absolute;pointer-events:none;z-index:1;';
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.appendChild(canvas);

    var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false;
    var pale = theme === 'light';
    var tint = o.shade || (pale ? '#b9c7de' : '#a8badb');
    var soft = pale ? 'rgba(46, 68, 118, 0.5)' : 'rgba(0, 0, 0, 0.4)';
    var maxDepth = Math.max(0, depth);

    var width = 0, height = 0, ratio = 1, count = 0;
    var heights = new Float32Array(0), full = new Float32Array(0);
    var base = new Float32Array(0), lip = new Float32Array(0);
    var area = 0, pieces = [], falling = [];
    var frame = 0, last = 0, hovered = false, visible = true, building = false;
    var buildAt = Infinity, spawn = 0, carry = 0;
    var pointerX = 0, pointerTime = 0, pointerSpeed = 0;

    function layout(keep) {
      var box = target.getBoundingClientRect();
      var hostBox = host.getBoundingClientRect();
      width = Math.max(1, box.width);
      height = Math.max(1, box.height);
      ratio = Math.min(2, window.devicePixelRatio || 1);
      var corner = Math.min(
        radius != null ? radius : (parseFloat(getComputedStyle(target).borderTopLeftRadius) || 0),
        width / 2, height / 2
      );
      // Positioned from the host's padding edge, so subtract its border to line up with the outer edge.
      canvas.style.left = (box.left - hostBox.left - host.clientLeft - SIDE) + 'px';
      canvas.style.top = (box.top - hostBox.top - host.clientTop - RISE) + 'px';
      canvas.style.width = (width + SIDE * 2) + 'px';
      canvas.style.height = (height + RISE + FALL) + 'px';
      canvas.width = Math.round((width + SIDE * 2) * ratio);
      canvas.height = Math.round((height + RISE + FALL) * ratio);
      count = Math.max(2, Math.ceil(width / STEP) + 1);
      heights = new Float32Array(count);
      full = new Float32Array(count);
      base = new Float32Array(count);
      lip = new Float32Array(count);
      area = 0;
      var rough = clamp(lumpiness, 0, 1);
      for (var i = 0; i < count; i++) {
        var x = Math.min(width, i * STEP);
        var edge = Math.min(x, width - x);
        var inset = corner - edge;
        base[i] = inset > 0 ? corner - Math.sqrt(Math.max(0, corner * corner - inset * inset)) : 0;
        var r = clamp((edge - corner * 0.22) / (corner * 0.5 + 10), 0, 1);
        var taper = Math.sqrt(1 - (1 - r) * (1 - r));
        var lumps = noise(x / 62 + variation * 17.3) * 0.6 + noise(x / 24 + variation * 5.1) * 0.4;
        var crown = 0.9 + 0.1 * Math.sin((Math.PI * x) / width);
        full[i] = maxDepth * taper * crown * (1 - rough * 0.7 * (1 - lumps));
        lip[i] = Math.max(0, overhang) * taper * Math.pow(noise(x / 17 + variation * 91.7), 1.6);
        heights[i] = full[i] * keep;
        area += full[i] * STEP;
      }
    }

    function coverage() {
      var have = 0;
      for (var i = 0; i < count; i++) have += heights[i] * STEP;
      return area > 0 ? have / area : 1;
    }

    function draw() {
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width + SIDE * 2, height + RISE + FALL);
      context.translate(SIDE, RISE);
      var gradient = context.createLinearGradient(0, -maxDepth, 0, overhang + 2);
      gradient.addColorStop(0, fade(color, pale ? 0.96 : 1));
      gradient.addColorStop(pale ? 0.62 : 0.68, fade(color, pale ? 0.84 : 1));
      gradient.addColorStop(1, fade(color, pale ? 0.1 : 0));
      var i = 0;
      while (i < count) {
        while (i < count && heights[i] < 0.12) i++;
        var from = i;
        while (i < count && heights[i] >= 0.12) i++;
        var to = i - 1;
        if (to <= from) continue;
        var outline = new Path2D();
        var crest = new Path2D();
        outline.moveTo(from * STEP, base[from]);
        crest.moveTo(from * STEP, base[from]);
        for (var k = from; k <= to; k++) {
          outline.lineTo(k * STEP, base[k] - heights[k]);
          crest.lineTo(k * STEP, base[k] - heights[k]);
        }
        for (var j = to; j >= from; j--) {
          outline.lineTo(j * STEP, base[j] + lip[j] * clamp(heights[j] / 2.5, 0, 1));
        }
        outline.closePath();
        context.fillStyle = tint;
        context.shadowColor = soft;
        context.shadowBlur = pale ? 4 : 6;
        context.shadowOffsetY = pale ? 0.5 : 2;
        context.fill(outline);
        context.shadowColor = 'transparent';
        context.shadowBlur = 0;
        context.shadowOffsetY = 0;
        context.fillStyle = gradient;
        context.fill(outline);
        if (!pale) {
          context.shadowColor = 'rgba(255, 255, 255, 0.5)';
          context.shadowBlur = 2.5;
        }
        context.strokeStyle = color;
        context.lineWidth = 1.2;
        context.lineJoin = 'round';
        context.stroke(crest);
      }
      context.shadowColor = 'transparent';
      context.shadowBlur = 0;
      context.shadowOffsetY = 0;
      var speck = pale ? tint : color;
      context.fillStyle = speck;
      falling.forEach(function (f) {
        context.globalAlpha = clamp((f.y + RISE) / 18, 0, 1) * clamp(1 - (f.y - 4) / 26, 0, 1) * 0.85;
        context.beginPath();
        context.arc(f.x + Math.sin(f.phase) * f.sway, f.y, f.size, 0, Math.PI * 2);
        context.fill();
      });
      pieces.forEach(function (p) {
        var fallFade = clamp(1 - (p.y - height - FALL * 0.45) / (FALL * 0.5), 0, 1);
        var alpha = p.dust ? clamp(1 - p.age / p.life, 0, 1) * 0.7 : fallFade;
        if (alpha <= 0) return;
        context.globalAlpha = alpha;
        context.fillStyle = p.dust ? speck : color;
        if (!p.dust) {
          context.shadowColor = soft;
          context.shadowBlur = 3;
          context.shadowOffsetY = 1;
        }
        context.beginPath();
        context.ellipse(p.x, p.y, p.size, p.size * p.squash, p.turn, 0, Math.PI * 2);
        context.fill();
        context.shadowColor = 'transparent';
        context.shadowBlur = 0;
        context.shadowOffsetY = 0;
      });
      context.globalAlpha = 1;
    }

    function shed(index, origin, amount, push) {
      var x = index * STEP;
      var top = heights[index];
      var away = x === origin ? (Math.random() < 0.5 ? -1 : 1) : Math.sign(x - origin);
      carry += amount * STEP;
      while (carry > 0) {
        var size = Math.random() < 0.12 ? 3 + Math.random() * 1.8 : 1.2 + Math.random() * 1.6;
        carry -= size * size * Math.PI * 1.15;
        pieces.push({
          x: x + (Math.random() - 0.5) * STEP * 2,
          y: base[index] - top + Math.random() * amount,
          vx: away * (6 + Math.random() * 34) * scatter + push * (0.5 + Math.random() * 0.5) + (Math.random() - 0.5) * 16,
          vy: -(4 + Math.random() * 36),
          size: size, squash: 0.62 + Math.random() * 0.38, turn: Math.random() * Math.PI,
          age: 0, life: 3, dust: false
        });
        if (Math.random() < 0.55) {
          pieces.push({
            x: x + (Math.random() - 0.5) * 6,
            y: base[index] - top + Math.random() * amount,
            vx: away * (8 + Math.random() * 46) * scatter + push * 0.4,
            vy: -(6 + Math.random() * 40),
            size: 0.5 + Math.random() * 0.6, squash: 1, turn: 0,
            age: 0, life: 0.7 + Math.random() * 0.9, dust: true
          });
        }
      }
    }

    function tick(now) {
      var elapsed = clamp((now - last) / 1000, 0, 0.04);
      last = now;
      if (!building && !hovered && visible && now >= buildAt) {
        building = true;
        buildAt = Infinity;
      }
      if (building) {
        var done = coverage();
        if (hovered || !visible) building = false;
        else if (done >= 0.985) {
          building = false;
          for (var i = 0; i < count; i++) heights[i] = full[i];
        } else {
          if (flakes) {
            spawn += elapsed * clamp(width / 8, 6, 60) * Math.max(0.12, 1 - done);
            while (spawn >= 1) {
              spawn -= 1;
              var fx = Math.random() * width;
              for (var tries = 0; tries < 5; tries++) {
                var idx = clamp(Math.round(fx / STEP), 0, count - 1);
                if (full[idx] - heights[idx] > 0.3) break;
                fx = Math.random() * width;
              }
              falling.push({
                x: fx, y: -RISE + 2, speed: 46 + Math.random() * 40,
                sway: 2 + Math.random() * 5, phase: Math.random() * Math.PI * 2,
                size: 0.7 + Math.random() * 0.8
              });
            }
          }
          var add = (maxDepth * elapsed) / Math.max(0.5, buildTime);
          for (var n = 0; n < count; n++) {
            var room = full[n] - heights[n];
            if (room > 0) heights[n] += Math.min(room, add * (0.4 + 1.2 * noise(n * 0.31 + now * 0.0011)));
          }
        }
      }
      falling = falling.filter(function (f) {
        f.y += f.speed * elapsed;
        f.phase += elapsed * 1.6;
        var index = clamp(Math.round(f.x / STEP), 0, count - 1);
        return f.y < base[index] - heights[index] + (full[index] > 0.5 ? 0 : 30);
      });
      pieces = pieces.filter(function (p) {
        p.age += elapsed;
        var pull = (p.dust ? 240 : 1250) * gravity;
        var drag = p.dust ? 2.6 : 0.5;
        p.vy += pull * elapsed;
        p.vx *= Math.exp(-drag * elapsed);
        p.vy *= Math.exp(-drag * elapsed);
        p.x += p.vx * elapsed;
        p.y += p.vy * elapsed;
        return p.dust ? p.age < p.life : p.y < height + FALL;
      });
      draw();
      if (building || falling.length || pieces.length || buildAt !== Infinity) frame = requestAnimationFrame(tick);
      else frame = 0;
    }

    function wake() {
      if (frame) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }

    function brush(clientX, push) {
      if (reduce) return;
      var box = target.getBoundingClientRect();
      var x = clamp(clientX - box.left, 0, width);
      var span = Math.max(4, reach);
      var from = Math.max(0, Math.floor((x - span) / STEP));
      var to = Math.min(count - 1, Math.ceil((x + span) / STEP));
      var moved = false;
      for (var i = from; i <= to; i++) {
        var stay = full[i] * smooth(0.45, 1, Math.abs(i * STEP - x) / span);
        var amount = heights[i] - stay;
        if (amount < 0.15) continue;
        shed(i, x, amount, push);
        heights[i] = stay;
        moved = true;
      }
      if (!moved) return;
      building = false;
      wake();
    }

    function rest(delay) {
      if (reduce) return;
      buildAt = performance.now() + delay;
      wake();
    }

    function follow(e) {
      var gap = e.timeStamp - pointerTime;
      var speed = gap > 0 && gap < 120 ? ((e.clientX - pointerX) / gap) * 1000 : 0;
      pointerSpeed = pointerSpeed * 0.4 + speed * 0.6;
      pointerX = e.clientX;
      pointerTime = e.timeStamp;
    }

    host.addEventListener('pointerenter', function (e) {
      hovered = true;
      buildAt = Infinity;
      pointerSpeed = 0;
      pointerX = e.clientX;
      pointerTime = e.timeStamp;
      if (trigger === 'hover') brush(e.clientX, 0);
    });
    host.addEventListener('pointermove', function (e) {
      follow(e);
      if (trigger !== 'hover') return;
      if (e.pointerType === 'mouse' || e.buttons) brush(e.clientX, clamp(pointerSpeed * 0.22, -150, 150));
    });
    host.addEventListener('pointerleave', function () {
      hovered = false;
      if (coverage() < 0.985) rest(900);
    });
    host.addEventListener('pointerdown', function (e) {
      if (trigger !== 'none') brush(e.clientX, 0);
      if (e.pointerType !== 'mouse') {
        hovered = false;
        rest(1600);
      }
    });

    layout(clamp(cover, 0, 1));
    draw();
    if (cover < 1) rest(400);

    new ResizeObserver(function () {
      var kept = coverage();
      layout(kept);
      draw();
    }).observe(target);
    new IntersectionObserver(function (entries) {
      visible = entries[entries.length - 1].isIntersecting;
      if (visible && coverage() < 0.985 && !hovered) rest(300);
    }).observe(target);
  }

  function init() {
    // Reduced motion: show the snow already settled and still, instead of falling in.
    var still = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false;
    document.querySelectorAll('[data-snowcap]').forEach(function (el, i) {
      snowCap(el, {
        theme: el.getAttribute('data-snowcap-theme') === 'dark' ? 'dark' : 'light',
        depth: parseFloat(el.getAttribute('data-snowcap-depth')) || 11,
        variation: i + 1,      // each element gets its own drift shape
        cover: still ? 1 : 0,  // start bare, then snow falls in on page load
        buildTime: 6
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
