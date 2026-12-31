/* PictureKit 正円選択。中心は画像全体、直径は短辺を1とする。 */
(() => {
  'use strict';
  function geometry(mask, width, height) {
    const r = mask.diameter * Math.min(width, height) / 2;
    return {
      cx: Math.max(r, Math.min(width - r, mask.x * width)),
      cy: Math.max(r, Math.min(height - r, mask.y * height)),
      r
    };
  }
  function fromEdge(center, edge, width, height) {
    const cx = center[0] * width, cy = center[1] * height;
    const r = Math.min(cx, width - cx, cy, height - cy,
      Math.hypot(edge[0] * width - cx, edge[1] * height - cy));
    return {x: center[0], y: center[1], diameter: 2 * r / Math.min(width, height)};
  }
  function startDrag(mask, pos, width, height) {
    const {cx, cy, r} = geometry(mask, width, height);
    const distance = Math.hypot(pos[0] * width - cx, pos[1] * height - cy);
    const tolerance = Math.min(12, r * .4);
    if (distance > r + tolerance) return null;
    return {resize: Math.abs(distance - r) <= tolerance, center: [cx / width, cy / height], start: pos};
  }
  function move(drag, mask, pos, width, height) {
    if (drag.resize) {
      const next = fromEdge(drag.center, pos, width, height);
      if (geometry(next, width, height).r >= 1) Object.assign(mask, next);
    } else {
      const {r} = geometry(mask, width, height);
      mask.x = Math.max(r / width, Math.min(1 - r / width, drag.center[0] + pos[0] - drag.start[0]));
      mask.y = Math.max(r / height, Math.min(1 - r / height, drag.center[1] + pos[1] - drag.start[1]));
    }
  }

  // The host commits only the returned selection. Cancel discards the entire draft.
  function edit(image, initial) {
    const mask = {...initial};
    const dialog = document.createElement('dialog');
    dialog.className = 'seui';
    dialog.setAttribute('aria-label', '丸く切り抜く');
    dialog.style.cssText = 'max-width:94vw;max-height:94dvh;box-sizing:border-box;overflow:auto;padding:14px;border:0;border-radius:8px;color:#fff;background:#243038;font:14px system-ui';
    dialog.innerHTML = '<strong>丸く切り抜く</strong><p>円の内側をドラッグして移動、円周をドラッグして大きさを調整します。</p>'
      + '<div data-preview tabindex="0" aria-label="円の位置（矢印キーで移動）" style="position:relative;width:fit-content;overflow:hidden;line-height:0;touch-action:none;margin:auto;cursor:move"><img alt="" draggable="false" style="display:block;width:auto;height:auto;max-width:min(80vw,850px);max-height:55dvh"><span style="position:absolute;pointer-events:none;box-sizing:border-box;border:2px solid white;border-radius:50%;box-shadow:0 0 0 200vmax #0009"></span></div>'
      + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px"><label>直径 <input type="range" min="1" max="100" step="0.1"></label><button type="button" value="cancel">キャンセル</button><button type="button" value="apply">適用</button></div>';
    const preview = dialog.querySelector('[data-preview]'), photo = preview.querySelector('img');
    const rim = preview.querySelector('span'), slider = dialog.querySelector('input');
    const width = image.naturalWidth, height = image.naturalHeight;
    function draw() {
      const {cx, cy, r} = geometry(mask, width, height);
      mask.x = cx / width;
      mask.y = cy / height;
      rim.style.left = (cx - r) / width * 100 + '%';
      rim.style.top = (cy - r) / height * 100 + '%';
      rim.style.width = 2 * r / width * 100 + '%';
      rim.style.height = 2 * r / height * 100 + '%';
      slider.value = mask.diameter * 100;
    }
    function point(e, rect) {
      return [(e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height];
    }
    let drag = null;
    preview.onpointerdown = e => {
      if (drag || e.button !== 0) return;
      const box = photo.getBoundingClientRect();
      const hit = startDrag(mask, point(e, box), box.width, box.height);
      if (hit) {
        drag = {...hit, id: e.pointerId};
        preview.setPointerCapture(e.pointerId);
      }
    };
    preview.onpointermove = e => {
      if (!drag || drag.id !== e.pointerId) return;
      const box = photo.getBoundingClientRect();
      move(drag, mask, point(e, box), box.width, box.height);
      draw();
    };
    preview.onlostpointercapture = () => { drag = null; };
    preview.onkeydown = e => {
      const offset = {ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1]}[e.key];
      if (!offset) return;
      mask.x += offset[0] * (e.shiftKey ? .05 : .005);
      mask.y += offset[1] * (e.shiftKey ? .05 : .005);
      draw();
      e.preventDefault();
    };
    slider.oninput = () => { mask.diameter = Number(slider.value) / 100; draw(); };
    dialog.onkeydown = e => e.stopPropagation();
    dialog.addEventListener('mousedown', e => e.stopPropagation());
    dialog.querySelectorAll('button').forEach(button => {
      button.onclick = () => dialog.close(button.value);
    });
    photo.src = image.currentSrc || image.src;
    draw();
    return new Promise(resolve => {
      dialog.onclose = () => {
        dialog.remove();
        resolve(dialog.returnValue === 'apply' ? mask : null);
      };
      document.body.appendChild(dialog);
      dialog.showModal();
    });
  }
  window.PictureKitCircle = {geometry, fromEdge, startDrag, move, edit};
})();
