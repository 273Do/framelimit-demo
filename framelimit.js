/*!
 * framelimit.js
 * Webページ全体の描画を指定したフレームレートに固定するライブラリ。
 *
 * 対象:
 *   - requestAnimationFrame（JSアニメーション / canvas / WebGL / GSAP / three.js など）
 *   - CSS Animation / CSS Transition / Web Animations API（element.animate）
 *   - pointermove / mousemove イベント（ページに届く回数を間引く）
 *   - カーソル（本物のカーソルを隠して、指定FPSで動く偽カーソルを描く）
 *   - <video>（canvasに重ねて指定FPSで描き直す）
 *
 * 使い方（どのスクリプトよりも先に <head> の先頭で読み込む）:
 *   <script src="framelimit.js" data-fps="12"><\/script>
 * または
 *   const limiter = new FrameLimiter({ fps: 12 }).start();
 *   limiter.setFps(8);
 *   limiter.stop();
 */
(function (global) {
  'use strict';

  const doc = global.document;

  // ---- ページのスクリプトに差し替えられる前に、ネイティブ関数を退避しておく ----
  const nativeRAF = global.requestAnimationFrame.bind(global);
  const nativeCAF = global.cancelAnimationFrame.bind(global);
  const AnimProto = global.Animation ? global.Animation.prototype : null;
  const nativePlay = AnimProto && AnimProto.play;
  const nativePause = AnimProto && AnimProto.pause;
  const nativeFinish = AnimProto && AnimProto.finish;
  const playStateDesc = AnimProto && Object.getOwnPropertyDescriptor(AnimProto, 'playState');
  const nativePlayState = (a) => playStateDesc.get.call(a);

  const report = global.reportError
    ? (e) => global.reportError(e)
    : (e) => setTimeout(() => { throw e; });

  const MOVE_TYPES = ['pointerrawupdate', 'pointermove', 'mousemove'];

  let active = null; // 同時に動かせるインスタンスは1つだけ

  class FrameLimiter {
    /**
     * @param {object} opts
     * @param {number}  [opts.fps=12]
     * @param {boolean} [opts.raf=true]         requestAnimationFrame を間引く
     * @param {boolean} [opts.animations=true]  CSS / Web Animations をコマ送りにする
     * @param {boolean} [opts.pointer=true]     pointermove / mousemove を間引く
     * @param {boolean} [opts.cursor=true]      偽カーソルに置き換える
     * @param {boolean} [opts.video=true]       <video> をコマ送りにする
     * @param {(el: Element) => 'default'|'pointer'|'text'} [opts.getCursorKind]
     */
    constructor(opts = {}) {
      this.options = {
        raf: true, animations: true, pointer: true, cursor: true, video: true,
        getCursorKind: defaultCursorKind,
        ...opts,
      };
      this.fps = clampFps(opts.fps ?? 12);
      this.running = false;

      this._managed = new Map();   // Animation -> 再生したいか (boolean)
      this._rafQueue = new Map();  // id -> callback
      this._rafFlushing = null;
      this._rafSeq = 1e7;          // ネイティブのIDと被りにくい値から始める
      this._pending = new Map();   // イベント種別 -> { e, target, mx, my }
      this._videos = new Map();    // HTMLVideoElement -> 描画用の情報
      this._videoList = doc.getElementsByTagName('video'); // ライブコレクション
      this._cursor = { x: -100, y: -100, target: null, visible: false, kind: '' };

      this._loop = this._loop.bind(this);
    }

    start() {
      if (this.running) return this;
      if (active && active !== this) active.stop();
      active = this;
      this.running = true;

      const o = this.options;
      if (o.raf) this._patchRAF();
      if (o.animations && AnimProto) this._patchAnimations();
      if (o.pointer || o.cursor) this._hookPointer();
      if (o.cursor) this._mountCursor();

      this._lastTick = this._nextTick = performance.now();
      this._loopId = nativeRAF(this._loop);
      return this;
    }

    stop() {
      if (!this.running) return this;
      this.running = false;
      if (active === this) active = null;
      nativeCAF(this._loopId);

      this._unpatchRAF();
      this._unpatchAnimations();
      this._unhookPointer();
      this._unmountCursor();
      for (const v of [...this._videos.keys()]) this._detachVideo(v);
      return this;
    }

    setFps(fps) {
      this.fps = clampFps(fps);
      this._nextTick = performance.now();
      return this;
    }

    // ------------------------------------------------------------------
    // メインループ: 毎フレーム（ディスプレイのリフレッシュレート）で回し、
    // 指定FPSの間隔が来たときだけ _tick で画面を進める
    // ------------------------------------------------------------------
    _loop(now) {
      if (!this.running) return;
      this._loopId = nativeRAF(this._loop);

      // 新しく始まったアニメーションの捕捉と、videoの位置合わせは毎フレーム行う
      // （ここを間引くと、1コマ分だけ滑らかに動いてしまったりスクロールでずれたりする）
      if (this.options.animations && AnimProto) this._captureAnimations();
      if (this.options.video) this._syncVideos();

      const interval = 1000 / this.fps;
      if (now >= this._nextTick - 1) { // 1msの誤差は許容する
        const dt = now - this._lastTick;
        this._lastTick = now;
        this._nextTick += interval;
        if (this._nextTick <= now) this._nextTick = now + interval;
        this._tick(now, dt);
      }
    }

    _tick(now, dt) {
      const o = this.options;
      if (o.pointer) this._flushPointer();
      if (o.raf) this._flushRAF(now);
      if (o.animations && AnimProto) this._stepAnimations(dt);
      if (o.video) this._drawVideos();
      if (o.cursor) this._renderCursor();
    }

    // ------------------------------------------------------------------
    // requestAnimationFrame
    // ------------------------------------------------------------------
    _patchRAF() {
      const self = this;
      global.requestAnimationFrame = function requestAnimationFrame(cb) {
        if (typeof cb !== 'function') {
          throw new TypeError("Failed to execute 'requestAnimationFrame': parameter 1 is not a function.");
        }
        const id = ++self._rafSeq;
        self._rafQueue.set(id, cb);
        return id;
      };
      global.cancelAnimationFrame = function cancelAnimationFrame(id) {
        if (self._rafQueue.delete(id)) return;
        if (self._rafFlushing && self._rafFlushing.delete(id)) return;
        nativeCAF(id);
      };
    }

    _flushRAF(now) {
      const batch = this._rafQueue;
      if (!batch.size) return;
      this._rafQueue = new Map();
      this._rafFlushing = batch;
      for (const [id, cb] of batch) {
        if (!batch.has(id)) continue; // 同じ回の中でキャンセルされた
        batch.delete(id);
        try { cb(now); } catch (e) { report(e); }
      }
      this._rafFlushing = null;
    }

    _unpatchRAF() {
      if (global.requestAnimationFrame === nativeRAF) return;
      global.requestAnimationFrame = nativeRAF;
      global.cancelAnimationFrame = nativeCAF;
      // 待たせていたコールバックはネイティブのrAFに渡す
      for (const cb of this._rafQueue.values()) nativeRAF(cb);
      this._rafQueue.clear();
    }

    // ------------------------------------------------------------------
    // CSS Animation / CSS Transition / Web Animations
    // すべて一時停止したうえで、tickごとに currentTime を手で進めてコマ送りにする
    // ------------------------------------------------------------------
    _patchAnimations() {
      const self = this;
      AnimProto.play = function play() {
        const r = nativePlay.call(this);
        if (self._shouldManage(this)) {
          nativePause.call(this);
          self._managed.set(this, true);
        }
        return r;
      };
      AnimProto.pause = function pause() {
        if (self._managed.has(this)) { self._managed.set(this, false); return; }
        return nativePause.call(this);
      };
      // ページ側からは「再生中」に見えるようにしておく
      Object.defineProperty(AnimProto, 'playState', {
        configurable: true,
        enumerable: playStateDesc.enumerable,
        get() {
          const s = nativePlayState(this);
          return s === 'paused' && self._managed.get(this) === true ? 'running' : s;
        },
      });
    }

    _unpatchAnimations() {
      if (!AnimProto || AnimProto.play === nativePlay) return;
      AnimProto.play = nativePlay;
      AnimProto.pause = nativePause;
      Object.defineProperty(AnimProto, 'playState', playStateDesc);
      for (const [a, wants] of this._managed) {
        if (wants && nativePlayState(a) === 'paused') {
          try { nativePlay.call(a); } catch (e) { /* 無視 */ }
        }
      }
      this._managed.clear();
    }

    _shouldManage(a) {
      // スクロール連動アニメーションなどは時間で動かないので触らない
      return a.timeline === doc.timeline;
    }

    _captureAnimations() {
      for (const a of doc.getAnimations()) {
        if (!this._shouldManage(a)) continue;
        if (nativePlayState(a) === 'running') {
          nativePause.call(a);
          this._managed.set(a, true);
        }
      }
    }

    _stepAnimations(dt) {
      for (const [a, wants] of this._managed) {
        const ps = nativePlayState(a);
        const target = a.effect && a.effect.target;
        if (ps === 'idle' || ps === 'finished' || (target && !target.isConnected)) {
          this._managed.delete(a);
          continue;
        }
        if (!wants || isCssPaused(a)) continue;

        const rate = a.playbackRate;
        if (!rate) continue;
        const t = (a.currentTime || 0) + dt * rate;
        const end = a.effect ? a.effect.getComputedTiming().endTime : 0;

        if ((rate > 0 && t >= end) || (rate < 0 && t <= 0)) {
          // 終端に着いたら finish() で終わらせる（animationend / transitionend も発火する）
          this._managed.delete(a);
          try { nativeFinish.call(a); } catch (e) { /* 無視 */ }
        } else {
          a.currentTime = t;
        }
      }
    }

    // ------------------------------------------------------------------
    // pointermove / mousemove
    // 本物のイベントは capture 段階で止め、tickごとに最新の1件だけ合成して配り直す
    // ------------------------------------------------------------------
    _hookPointer() {
      const throttle = this.options.pointer;
      this._onMove = (e) => {
        if (!e.isTrusted) return; // 自分やページが合成したイベントはそのまま通す
        const c = this._cursor;
        c.x = e.clientX; c.y = e.clientY; c.visible = true;
        const target = e.composedPath()[0] || e.target;
        c.target = target;
        if (!throttle) return;

        e.stopImmediatePropagation();
        const p = this._pending.get(e.type);
        this._pending.set(e.type, {
          e,
          target,
          mx: (p ? p.mx : 0) + (e.movementX || 0),
          my: (p ? p.my : 0) + (e.movementY || 0),
        });
      };
      this._onLeave = () => { this._cursor.visible = false; };

      for (const t of MOVE_TYPES) global.addEventListener(t, this._onMove, { capture: true });
      doc.documentElement.addEventListener('mouseleave', this._onLeave);
    }

    _unhookPointer() {
      if (!this._onMove) return;
      for (const t of MOVE_TYPES) global.removeEventListener(t, this._onMove, { capture: true });
      doc.documentElement.removeEventListener('mouseleave', this._onLeave);
      this._onMove = this._onLeave = null;
      this._pending.clear();
    }

    _flushPointer() {
      if (!this._pending.size) return;
      const batch = this._pending;
      this._pending = new Map();
      for (const { e, target, mx, my } of batch.values()) {
        let t = target;
        if (!t || !t.isConnected) t = doc.elementFromPoint(e.clientX, e.clientY) || doc;
        try { t.dispatchEvent(cloneMoveEvent(e, mx, my)); } catch (err) { report(err); }
      }
    }

    // ------------------------------------------------------------------
    // 偽カーソル
    // ------------------------------------------------------------------
    _mountCursor() {
      const style = doc.createElement('style');
      style.setAttribute('data-framelimit', '');
      style.textContent = '*,*::before,*::after{cursor:none!important}';
      (doc.head || doc.documentElement).appendChild(style);

      const el = doc.createElement('div');
      el.setAttribute('data-framelimit', '');
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText =
        'position:fixed;left:0;top:0;width:24px;height:24px;pointer-events:none;' +
        'z-index:2147483647;display:none;will-change:transform;contain:strict;';
      doc.documentElement.appendChild(el);

      this._cursorStyle = style;
      this._cursorEl = el;
      this._cursor.kind = '';
    }

    _unmountCursor() {
      if (this._cursorEl) this._cursorEl.remove();
      if (this._cursorStyle) this._cursorStyle.remove();
      this._cursorEl = this._cursorStyle = null;
    }

    _renderCursor() {
      const el = this._cursorEl;
      if (!el) return;
      const c = this._cursor;
      if (!c.visible) { el.style.display = 'none'; return; }

      let kind = 'default';
      try { kind = this.options.getCursorKind(c.target) || 'default'; } catch (e) { /* 無視 */ }
      const shape = CURSORS[kind] || CURSORS.default;
      if (kind !== c.kind) { el.innerHTML = shape.svg; c.kind = kind; }

      el.style.display = 'block';
      el.style.transform = `translate(${c.x - shape.hx}px, ${c.y - shape.hy}px)`;
    }

    // ------------------------------------------------------------------
    // <video>
    // 元のvideoは透明にしてその場に残し、すぐ後ろに置いたcanvasへtickごとに1コマ描く
    // ------------------------------------------------------------------
    _syncVideos() {
      for (const v of this._videoList) {
        if (!this._videos.has(v)) this._attachVideo(v);
      }
      // 先にまとめて読み取り、あとでまとめて書き込む（レイアウトの再計算を減らす）
      const updates = [];
      for (const [v, rec] of this._videos) {
        if (!v.isConnected) { this._detachVideo(v); continue; }
        const vr = v.getBoundingClientRect();
        const cr = rec.canvas.getBoundingClientRect();
        updates.push([v, rec, vr, cr]);
      }
      for (const [v, rec, vr, cr] of updates) {
        const c = rec.canvas;
        const w = v.clientWidth, h = v.clientHeight;
        if (!vr.width || !vr.height || !w || !h) { c.style.display = 'none'; rec.shown = false; continue; }
        if (!rec.shown) {
          c.style.display = 'block';
          rec.shown = true;
          continue; // 非表示だった間は位置が取れないので、次のフレームで合わせる
        }
        rec.left += vr.left + v.clientLeft - cr.left;
        rec.top += vr.top + v.clientTop - cr.top;
        c.style.left = rec.left + 'px';
        c.style.top = rec.top + 'px';
        c.style.width = w + 'px';
        c.style.height = h + 'px';
      }
    }

    _attachVideo(v) {
      if (!v.parentNode) return;
      const canvas = doc.createElement('canvas');
      canvas.setAttribute('data-framelimit', '');
      canvas.setAttribute('aria-hidden', 'true');
      canvas.style.cssText =
        'position:absolute;left:0;top:0;margin:0;padding:0;border:0;' +
        'pointer-events:none;display:none;';
      v.after(canvas);
      this._videos.set(v, {
        canvas,
        ctx: canvas.getContext('2d'),
        left: 0,
        top: 0,
        shown: false,
        prevOpacity: v.style.getPropertyValue('opacity'),
        prevPriority: v.style.getPropertyPriority('opacity'),
      });
      v.style.setProperty('opacity', '0', 'important');
    }

    _detachVideo(v) {
      const rec = this._videos.get(v);
      if (!rec) return;
      rec.canvas.remove();
      if (rec.prevOpacity) v.style.setProperty('opacity', rec.prevOpacity, rec.prevPriority);
      else v.style.removeProperty('opacity');
      this._videos.delete(v);
    }

    _drawVideos() {
      const dpr = global.devicePixelRatio || 1;
      for (const [v, rec] of this._videos) {
        if (!rec.shown) continue;
        const { canvas, ctx } = rec;

        // まだ1コマ目が無い（ポスター表示中など）は、元のvideoをそのまま見せる
        if (v.readyState < 2 || !v.videoWidth) {
          v.style.removeProperty('opacity');
          canvas.style.visibility = 'hidden';
          continue;
        }
        v.style.setProperty('opacity', '0', 'important');
        canvas.style.visibility = '';

        const cw = v.clientWidth, ch = v.clientHeight;
        const W = Math.max(1, Math.round(cw * dpr));
        const H = Math.max(1, Math.round(ch * dpr));
        if (canvas.width !== W) canvas.width = W;
        if (canvas.height !== H) canvas.height = H;

        const fit = getComputedStyle(v).objectFit;
        const r = fitRect(fit, v.videoWidth, v.videoHeight, W, H);
        ctx.clearRect(0, 0, W, H);
        try { ctx.drawImage(v, r.x, r.y, r.w, r.h); } catch (e) { /* 無視 */ }
      }
    }
  }

  // ---------------------------------------------------------------------
  // ヘルパー
  // ---------------------------------------------------------------------
  function clampFps(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return 12;
    return Math.min(240, Math.max(0.5, n));
  }

  // CSSの animation-play-state: paused を自前で反映する。
  // JSで一度 pause() したCSSアニメーションには、CSS側の play-state が効かなくなるため。
  function isCssPaused(a) {
    if (!global.CSSAnimation || !(a instanceof global.CSSAnimation)) return false;
    const t = a.effect && a.effect.target;
    if (!t) return false;
    const cs = getComputedStyle(t, a.effect.pseudoElement || null);
    const names = cs.animationName.split(',').map((s) => s.trim());
    const states = cs.animationPlayState.split(',').map((s) => s.trim());
    const i = names.indexOf(a.animationName);
    return i >= 0 && states[i % states.length] === 'paused';
  }

  function cloneMoveEvent(e, mx, my) {
    const init = {
      bubbles: e.bubbles, cancelable: e.cancelable, composed: e.composed,
      view: e.view, detail: e.detail,
      screenX: e.screenX, screenY: e.screenY, clientX: e.clientX, clientY: e.clientY,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
      button: e.button, buttons: e.buttons, relatedTarget: e.relatedTarget,
      movementX: mx, movementY: my,
    };
    if (global.PointerEvent && e instanceof global.PointerEvent) {
      Object.assign(init, {
        pointerId: e.pointerId, width: e.width, height: e.height,
        pressure: e.pressure, tangentialPressure: e.tangentialPressure,
        tiltX: e.tiltX, tiltY: e.tiltY, twist: e.twist,
        pointerType: e.pointerType, isPrimary: e.isPrimary,
      });
      return new global.PointerEvent(e.type, init);
    }
    return new MouseEvent(e.type, init);
  }

  function fitRect(fit, vw, vh, W, H) {
    if (fit === 'fill') return { x: 0, y: 0, w: W, h: H };
    let s;
    if (fit === 'cover') s = Math.max(W / vw, H / vh);
    else if (fit === 'none') s = 1;
    else if (fit === 'scale-down') s = Math.min(1, W / vw, H / vh);
    else s = Math.min(W / vw, H / vh); // contain（videoの既定値）
    const w = vw * s, h = vh * s;
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  }

  // 全カーソルを cursor:none にしているため、本来のカーソル形状は取得できない。
  // 要素の種類から推測する（options.getCursorKind で差し替え可能）
  function defaultCursorKind(el) {
    if (!el || el.nodeType !== 1) return 'default';
    if (el.closest(
      'textarea,[contenteditable=""],[contenteditable="true"],input:not([type]),' +
      'input[type=text],input[type=search],input[type=email],input[type=url],' +
      'input[type=password],input[type=number],input[type=tel]'
    )) return 'text';
    if (el.closest(
      'a[href],button,summary,label,select,[role=button],[role=link],[role=tab],' +
      'input[type=button],input[type=submit],input[type=reset],input[type=checkbox],' +
      'input[type=radio],input[type=range],input[type=file],[onclick]'
    )) return 'pointer';
    return 'default';
  }

  const CURSORS = {
    default: {
      hx: 3, hy: 2,
      svg: '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M3 2 L3 19 L7.5 14.6 L10.6 21.4 L13.4 20.2 L10.4 13.6 L16.6 13.6 Z" ' +
        'fill="#000" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    },
    pointer: {
      hx: 8, hy: 2,
      svg: '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M8 2c.9 0 1.6.7 1.6 1.6V10h.4V8.4c0-.8.7-1.5 1.5-1.5s1.5.7 1.5 1.5V10h.4V9.2' +
        'c0-.8.7-1.5 1.5-1.5s1.5.7 1.5 1.5V11h.3c0-.8.7-1.4 1.5-1.4s1.5.7 1.5 1.5v4.6' +
        'c0 3.4-2.5 5.8-5.8 5.8h-1.6c-1.9 0-3.4-.9-4.5-2.4L4 13.3c-.5-.7-.4-1.7.3-2.2' +
        '.7-.5 1.7-.4 2.2.3l.0 0V3.6C6.4 2.7 7.1 2 8 2z" ' +
        'fill="#fff" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/></svg>',
    },
    text: {
      hx: 12, hy: 12,
      svg: '<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M8.5 3.5h7M8.5 20.5h7M12 3.5v17" stroke="#fff" stroke-width="4" stroke-linecap="round"/>' +
        '<path d="M8.5 3.5h7M8.5 20.5h7M12 3.5v17" stroke="#000" stroke-width="1.6" stroke-linecap="round"/></svg>',
    },
  };

  // ---------------------------------------------------------------------
  // 公開 + <script data-fps> による自動起動
  // ---------------------------------------------------------------------
  global.FrameLimiter = FrameLimiter;
  if (typeof module === 'object' && module.exports) module.exports = FrameLimiter;

  const script = doc.currentScript;
  if (script && script.dataset && script.dataset.fps) {
    const flag = (k) => script.dataset[k] !== 'false';
    global.frameLimiter = new FrameLimiter({
      fps: Number(script.dataset.fps),
      raf: flag('raf'),
      animations: flag('animations'),
      pointer: flag('pointer'),
      cursor: flag('cursor'),
      video: flag('video'),
    }).start();
  }
})(window);
