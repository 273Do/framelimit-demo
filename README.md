# framelimit.js

Webページ全体の描画を、指定したフレームレートに固定するライブラリです。
依存ライブラリはありません。

## 対象

| 対象 | 方法 |
| --- | --- |
| `requestAnimationFrame`（canvas / WebGL / GSAP / three.js など） | コールバックを溜めて、指定FPSの間隔でまとめて実行 |
| CSS Animation / CSS Transition / `element.animate()` | 一時停止し、tickごとに `currentTime` を経過時間ぶん進める |
| `pointermove` / `mousemove` | capture段階で止め、tickごとに最新の1件だけ配り直す |
| カーソル | 本物を `cursor: none` で隠し、指定FPSで動く偽カーソルを描く |
| `<video>` | 元のvideoを透明にし、重ねたcanvasにtickごとに1コマ描く |

## 使い方

ページのどのスクリプトよりも先に、`<head>` の先頭で読み込みます。

```html
<script src="framelimit.js" data-fps="12"></script>
```

`data-cursor="false"` のように書くと、項目ごとに無効にできます（`raf` / `animations` / `pointer` / `cursor` / `video`）。

JSから操作する場合:

```js
const limiter = new FrameLimiter({
  fps: 12,
  raf: true,
  animations: true,
  pointer: true,
  cursor: true,
  video: true,
}).start();

limiter.setFps(8);
limiter.stop();
```

## 仕組み

本物の `requestAnimationFrame` で毎フレーム回るループを持ち、`1000 / fps` ミリ秒たったときだけ、せき止めていた変化をまとめて反映します。

- **時間で動くもの**（CSSアニメーション）は止めておき、tickごとに時間を進める
- **呼ばれたら動くもの**（rAF・マウスイベント）は呼び出しを溜め、tickごとにまとめて実行する
- **ブラウザ側で処理されて遅くできないもの**（カーソル・動画）は隠し、tickごとに描き直す偽物を被せる

## 制限

- `:hover` の切り替わりとスクロールは遅くなりません（ホバーで始まるトランジション自体はコマ送りになります）
- `setTimeout` / `setInterval` によるアニメーション、GIF、iframe の中身は対象外です
- 読み込みより前に `requestAnimationFrame` を変数に保存しているコードには効きません
- 配り直したマウスイベントは `isTrusted === false` です
- videoのネイティブコントロールは見えなくなります（クリックは効きます）
- `stop()` したあとは、そのCSSアニメーションに CSS の `animation-play-state` が効かなくなります

## デモ

`demo.html` をブラウザで開くと、各要素がコマ送りになる様子とFPSの切り替えを確認できます。
