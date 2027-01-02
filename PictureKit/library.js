(() => {
  const dialog = $("catalogDialog");
  const selected = new Set();
  const selectionPhotos = new Map();
  const pageSize = 100;
  let page = {folders: [], photos: [], count: 0};
  let offset = 0, requestNumber = 0, searchTimer, busy = false;

  async function post(route, body, binary = false, signal) {
    const response = await fetch("/api/" + route, {
      method: "POST",
      headers: {"Content-Type": binary ? "application/octet-stream" : "application/json"},
      signal,
      body: binary ? body : JSON.stringify(body)
    });
    if (!response.ok) {
      const error = await response.json();
      throw Error(error.error || "処理できませんでした");
    }
    return response;
  }

  const catalog = async (action, fields) => (await post("catalog/" + action, fields)).json();
  function bind(id, callback, event = "click") {
    $(id).addEventListener(event, async e => {
      e.preventDefault();
      try { await callback(e); }
      catch (error) { ($("developPresetDialog").open ? $("developPresetStatus") : $("compareDialog").open ? $("compareStatus") : $("variantsDialog").open ? $("variantStatus") : dialog.open ? $("catalogStatus") : $("status")).textContent = friendly(error); }
    });
  }

  function controls() {
    const folder = Number($("catalogFolder").value);
    $("catalogScan").disabled = !folder;
    $("catalogRemove").disabled = !folder;
    $("catalogPrev").disabled = offset === 0;
    $("catalogNext").disabled = offset + pageSize >= page.count;
    $("catalogSelect").disabled = !page.photos.length;
    const specs=selectedSpecs();
    const available=specs.every(spec=>spec.photo?spec.photo.online:spec.data&&!spec.data.offline);
    $("catalogCompare").disabled = selected.size !== 2 || !available;
    $("catalogMatch").disabled = $("catalogCompare").disabled;
    $("catalogCutouts").disabled=!specs.some(spec=>spec.photo || spec.data);
    $("focusStack").disabled = selected.size < 2 || !available;
    $("batchPresetPreview").disabled = !selected.size || !$("batchPreset").value;
    $("catalogSync").disabled = !selected.size || !token || readyPhotoToken !== token;
    const indexed = [...selected].map(k => selectionPhotos.get(k)).filter(Boolean);
    $("cacheOffline").disabled = !indexed.some(p => p.online && !p.offlinePreview);
    $("removeOffline").disabled = !indexed.some(p => p.offlinePreview);
    $("catalogSync").textContent = "同期をプレビュー";
    $("catalogSyncUndo").disabled = !sessionStorage.getItem("picturekitLastSync");
    $("syncSource").textContent = token ? "補正のコピー元　" + fileName : "補正のコピー元を開いてください";
  }

  function checkbox(key, name, photo = null) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.setAttribute("aria-label", name + "を比較・同期の対象に選択");
    box.checked = selected.has(key);
    box.onchange = () => {
      if (box.checked) {
        selected.add(key);
        if (photo) selectionPhotos.set(key, photo);
      } else {
        selected.delete(key); selectionPhotos.delete(key);
      }
      controls();
    };
    return box;
  }

  function reviewFields(photo) {
    const group = document.createElement("div");
    group.className = "review-fields";
    for (const [field, label, entries] of [
      ["rating", "星", Array.from({length: 6}, (_, n) => [n, n ? "★" + n : "星なし"])],
      ["pick", "採否", [["", "未判定"], ["pick", "採用"], ["reject", "見送り"]]]
    ]) {
      const select = document.createElement("select");
      select.setAttribute("aria-label", photo.relative + "の" + label);
      for (const [value, text] of entries) select.add(new Option(text, value));
      select.value = String(photo[field] ?? entries[0][0]);
      select.disabled = !photo.fingerprint;
      select.onchange = async () => {
        const value = field === "rating" ? Number(select.value) : select.value;
        group.inert = true;
        try {
          stashCurrent(); await recipeWrites;
          const result = await catalog("review", {id: photo.id, fingerprint: photo.fingerprint, changes: {[field]: value}});
          for (const p of [...page.photos, ...selectionPhotos.values()]) {
            if (p.fingerprint === result.fingerprint) Object.assign(p, result);
          }
          Object.assign(photo, result);
          for (const p of photos) {
            if (p.project || p.fingerprint !== result.fingerprint) continue;
            p.rating = result.rating; p.pick = result.pick;
            p.recipe = {...(p.recipe || defaultRecipeFor(p)), rating: p.rating, pick: p.pick};
          }
          for (const pane of comparison?.panes || []) {
            if (!pane.fields || pane.photo.fingerprint !== result.fingerprint) continue;
            Object.assign(pane.photo, result);
            const fields = reviewFields(pane.photo);
            pane.fields.replaceWith(fields);
            pane.fields = fields;
          }
          syncRatingUI(); renderStrip(); await refresh();
        } catch (error) {
          select.value = String(photo[field]);
          $(comparison ? "compareStatus" : "catalogStatus").textContent = friendly(error);
        } finally { group.inert = false; }
      };
      group.append(select);
    }
    return group;
  }

  function showPage() {
    const folders = new Map(page.folders.map(f => [f.id, f]));
    const rows = $("catalogRows");
    rows.replaceChildren();
    for (const p of page.photos) {
      const folder = folders.get(p.folder);
      const row = document.createElement("div");
      row.className = "catalog-card";
      p.online = folder.online;
      p.path = folder.path + "/" + p.relative;
      const open = document.createElement("button");
      open.className = "catalog-open";
      open.title = p.path;
      const thumb = document.createElement("img");
      thumb.loading = "lazy"; thumb.alt = ""; thumb.decoding = "async";
      thumb.onerror = () => { thumb.alt = "プレビューなし"; };
      thumb.src = "/api/catalog-thumbnail/" + p.id + "?v=" + (p.fingerprint || "");
      const caption = document.createElement("span");
      p.label = folder.path.split("/").pop() + "/" + p.relative;
      caption.textContent = p.label;
      const metaText = [p.date, p.camera, p.pair && "RAW＋JPEG", p.offlinePreview && "仮現像保存済み"].filter(Boolean).join("　");
      if (metaText) {
        const detail = document.createElement("small"); detail.textContent = metaText;
        caption.append(detail);
      }
      open.append(thumb, caption);
      const key = "id:" + p.id;
      const box = checkbox(key, open.textContent, p);
      if (box.checked) selectionPhotos.set(key, p);
      open.disabled = box.disabled = !folder.online && !p.offlinePreview;
      open.onclick = () => task(async () => {
        const existing = photos.findIndex(photo => photo.catalogId === p.id && photo.fingerprint === p.fingerprint);
        if (existing >= 0) { photos[existing].pair=p.pair; selectPhoto(existing); }
        else {
          const data = await catalog("open", {id:p.id, fingerprint:p.fingerprint, allowOffline:true});
          addOpenedPhoto({...data, catalogId: p.id}); selectPhoto(photos.length - 1);
        }
        dialog.close();
      });
      const meta = document.createElement("div");
      meta.className = "catalog-meta";
      meta.append(box, reviewFields(p));
      if (p.online && p.pairOptions?.length && (!p.pair || p.pairOptions.length > 1)) {
        const choose = document.createElement("select");
        choose.setAttribute("aria-label", p.relative + "のペアJPEG");
        choose.add(new Option("ペアJPEGを選ぶ", ""));
        for (const j of p.pairOptions) choose.add(new Option(j.path + (j.edited ? "（現像書き出し）" : ""), j.id));
        choose.value = p.pair?.id || "";
        choose.onchange = () => task(async () => {
          const jpeg = p.pairOptions.find(j => j.id === +choose.value);
          if (!jpeg) return;
          await catalog("pair", {id:p.id, fingerprint:p.fingerprint, jpeg:jpeg.id, jpegFingerprint:jpeg.fingerprint});
          for (const photo of photos) if (photo.catalogId === p.id) photo.pair = jpeg;
          await refresh(); $("catalogStatus").textContent = "ペアを保存しました";
        });
        meta.append(choose);
      }
      row.append(open, meta);
      rows.append(row);
    }
    const opened = $("syncOpened");
    opened.replaceChildren();
    for (const p of photos) {
      const label = document.createElement("label");
      label.append(checkbox("token:" + p.token, p.name), document.createTextNode(" " + p.name));
      opened.append(label);
    }
    $("catalogOpened").hidden = !opened.children.length;
    $("catalogCount").textContent = page.count ? (offset + 1) + "–" + Math.min(offset + pageSize, page.count) + " / " + page.count + "枚" : "0枚";
    controls();
  }

  function searchFilters(folder = Number($("catalogFolder").value) || 0) {
    return {folder, query:$("catalogQuery").value.trim(), keyword:$("catalogKeyword").value.trim(),
            min_stars:Number($("catalogRating").value), pick:$("catalogPick").value};
  }

  async function refresh(folder = Number($("catalogFolder").value) || 0) {
    const number = ++requestNumber;
    const result = await catalog("list", {...searchFilters(folder), offset, groupPairs:$("groupPairs").checked});
    if (number !== requestNumber) return;
    page = result;
    const searches = $("savedSearch"), previous = searches.value;
    searches.replaceChildren(...Object.keys(page.collections).map(n => new Option(n, n)));
    if (Object.hasOwn(page.collections, previous)) searches.value = previous;
    $("useSearch").disabled = $("deleteSearch").disabled = !searches.length;
    if (!page.folders.length) $("catalogFolderTools").open = true;
    if (offset && offset >= page.count) { offset = 0; return refresh(folder); }
    const select = $("catalogFolder");
    select.replaceChildren(new Option("すべての登録フォルダ", "0"));
    for (const f of page.folders) select.add(new Option(f.path + (f.online ? "" : "（未接続）"), f.id));
    select.value = String(folder);
    showPage();
  }

  async function task(work) {
    if (busy) return;
    busy = true;
    dialog.inert = true;
    $("catalogStatus").textContent = "処理中…";
    try { await work(); }
    catch (error) { $("catalogStatus").textContent = friendly(error); }
    finally { busy = false; dialog.inert = false; controls(); }
  }

  async function scan(path) {
    const data = await catalog("scan", {path});
    offset = 0; $("catalogQuery").value = "";
    $("catalogFolderTools").open = false;
    await refresh(data.folder);
    $("catalogStatus").textContent = data.count + "枚を登録しました";
  }

  bind("showCatalog", async () => {
    selected.clear(); selectionPhotos.clear(); offset = 0; $("catalogStatus").textContent = "";
    $("catalogRows").replaceChildren();
    dialog.showModal();
    await task(async () => {
      stashCurrent(); await recipeWrites; await refresh();
      $("catalogStatus").textContent = "";
    });
  });
  bind("catalogClose", () => dialog.close());
  dialog.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
  bind("catalogChoose", () => task(async () => {
    const {path} = await catalog("choose", {});
    if (path) { $("catalogPath").value = path; await scan(path); }
    else $("catalogStatus").textContent = "";
  }));
  bind("catalogForm", () => task(() => scan($("catalogPath").value.trim())), "submit");
  bind("catalogScan", () => task(() => scan(page.folders.find(f => f.id === Number($("catalogFolder").value)).path)));
  bind("catalogRemove", () => task(async () => {
    await catalog("remove", {folder: Number($("catalogFolder").value)});
    selected.clear(); selectionPhotos.clear(); offset = 0; await refresh(0);
    $("catalogStatus").textContent = "フォルダの登録を解除しました";
  }));
  bind("catalogFolder", () => { offset = 0; return refresh(); }, "change");
  for (const id of ["catalogRating", "catalogPick"]) bind(id, () => { offset = 0; return refresh(); }, "change");
  bind("searchForm", () => task(async () => {
    const name = $("searchName").value.trim();
    await catalog("save-search", {...searchFilters(), name});
    await refresh(); $("savedSearch").value = name; $("searchName").value = "";
    $("catalogStatus").textContent = name + "を保存しました";
  }), "submit");
  bind("useSearch", () => task(async () => {
    const fields = page.collections[$("savedSearch").value];
    if (!fields) return;
    clearTimeout(searchTimer);
    $("catalogQuery").value = fields.query; $("catalogKeyword").value = fields.keyword;
    $("catalogRating").value = fields.min_stars; $("catalogPick").value = fields.pick;
    offset = 0; await refresh(fields.folder); $("catalogStatus").textContent = "";
  }));
  bind("deleteSearch", () => task(async () => {
    await catalog("delete-search", {name:$("savedSearch").value});
    await refresh(); $("catalogStatus").textContent = "検索条件を削除しました";
  }));
  for (const field of ["catalogQuery","catalogKeyword"]) bind(field, () => {
    clearTimeout(searchTimer); ++requestNumber;
    searchTimer = setTimeout(() => { offset = 0; refresh().catch(e => $("catalogStatus").textContent = friendly(e)); }, 180);
  }, "input");
  bind("catalogPrev", () => { offset = Math.max(0, offset - pageSize); return refresh(); });
  bind("catalogNext", () => { offset += pageSize; return refresh(); });
  bind("catalogSelect", () => {
    const boxes = [...$("catalogRows").querySelectorAll("input:not(:disabled)")];
    const on = boxes.some(box => !box.checked);
    for (const box of boxes) { box.checked = on; box.onchange(); }
  });
  bind("groupPairs", () => { selected.clear(); selectionPhotos.clear(); offset = 0; return refresh(); }, "change");
  for (const [id, save] of [["cacheOffline",true],["removeOffline",false]]) bind(id, () => task(async () => {
    const targets = [...selected].map(k => selectionPhotos.get(k)).filter(p => p && (save ? p.online && !p.offlinePreview : p.offlinePreview));
    let done = 0;
    try {
      for (const p of targets) {
        $("catalogStatus").textContent = (done+1)+"/"+targets.length+"　"+p.relative;
        await catalog(save ? "offline-save" : "offline-remove", {id:p.id, fingerprint:p.fingerprint});
        p.offlinePreview = save; done++;
      }
    } finally { await refresh(); }
    $("catalogStatus").textContent = done + (save ? "枚を仮現像用に保存しました" : "枚の仮現像データを削除しました");
  }));

  let reconnecting = false;
  async function reconnect(manual=false) {
    const p = photos[photoIndex];
    if (!p?.offline || readyPhotoToken !== p.token || reconnecting || document.querySelector("dialog[open]")) return;
    reconnecting = true;
    const ref = {id:p.catalogId, fingerprint:p.fingerprint};
    try {
      if (!(await catalog("availability", ref)).online) {
        if (manual) $("status").textContent = "元写真のドライブを接続してください";
        return;
      }
      const full = await catalog("open", {...ref, offlineToken:p.token});
      if (photos[photoIndex] !== p || document.querySelector("dialog[open]")) { await post("close",{token:full.token}); return; }
      // Keep edits made while the full RAW was decoding.
      stashCurrent(); await recipeWrites;
      if (photos[photoIndex] !== p) { await post("close",{token:full.token}); return; }
      const old = p.token, current = settings();
      readyPhotoToken = "";
      Object.assign(p, full, {recipe:current, restored:true});
      selectPhoto(photoIndex);
      await post("close", {token:old});
    } catch (error) { if (manual) $("status").textContent = friendly(error); }
    finally { reconnecting = false; }
  }
  bind("restoreOriginal", () => reconnect(true));
  window.addEventListener("focus", () => reconnect());
  setInterval(() => { if (!document.hidden) reconnect(); }, 6000);

  bind("catalogSync", () => task(async () => {
    if (!token || readyPhotoToken !== token) throw Error("コピー元を開いてください");
    const keys = [];
    if ($("syncExposure").checked) keys.push("exposure");
    if ($("syncWB").checked) keys.push("temperature", "tint");
    if ($("syncTone").checked) keys.push("contrast","shadows","highlights","whites","blacks");
    if (!keys.length) throw Error("同期する項目を選んでください");
    stashCurrent(); await recipeWrites;
    const base = settings(), values = Object.fromEntries(keys.map(k => [k, base[k]]));
    const labels = {exposure:"露出",temperature:"色温度",tint:"色かぶり",contrast:"コントラスト",highlights:"ハイライト",shadows:"シャドウ",whites:"白レベル",blacks:"黒レベル"};
    const plan = await catalog("sync-plan", {source:token, values, targets:selectionTargets()});
    previewPlan("sync", plan, plan.count+"枚に同期　"+keys.map(k=>labels[k]).join("・"));
  }));

  function selectedSpecs(){
    return [...selected].map(key=>key.startsWith("id:")?{photo:selectionPhotos.get(key)}:
      {data:photos.find(p=>p.token===key.slice(6))});
  }
  function selectionTargets() {
    return [...selected].map(key => {
      const [kind,id] = key.split(":");
      return kind === "id" ? {id:Number(id), fingerprint:selectionPhotos.get(key).fingerprint} : {token:id};
    });
  }

  function previewPlan(kind, plan, title) {
    const ref = plan.sample;
    const photo = ref.id ? selectionPhotos.get("id:"+ref.id) : null;
    const data = ref.token ? photos.find(p => p.token === ref.token) : null;
    const spec = {photo, data, snapshot:plan.before};
    const name = photo?.label || data.name;
    if (plan.unavailable.length) title += "（一部の写真で対象外：" + plan.unavailable.join("・") + "）";
    startComparison(kind, [{...spec,label:name+"　適用前"}, {...spec,label:name+"　適用後",patch:plan.values}], title, plan);
    $("catalogStatus").textContent = "";
  }
  bind("batchPreset", controls, "change");
  bind("batchPresetPreview", () => task(async () => {
    stashCurrent(); await recipeWrites;
    const preset = $("batchPreset").selectedOptions[0];
    const plan = await catalog("sync-plan", {preset:Number(preset.value), targets:selectionTargets()});
    previewPlan("preset", plan, "「"+preset.text+"」を"+plan.count+"枚に適用");
  }));

  function updateSyncedPhotos(result) {
    for (const change of result.updates) {
      for (const p of photos) {
        if (change.projectToken ? p.token !== change.projectToken : p.project || p.fingerprint !== change.fingerprint) continue;
        p.recipe = {...(p.recipe || defaultRecipeFor(p)), ...change.values};
        for (const key of change.removed || []) delete p.recipe[key];
        if (p.token === readyPhotoToken && token === p.token) {
          if (maskIndex >= 0) setScope(-1);
          applyRecipe({...defaultRecipeFor(p), ...p.recipe});
        }
      }
    }
  }
  bind("syncConfirm", async () => {
    const s = comparison;
    if (!s?.ready || !s.plan || s.applying || $("syncConfirm").disabled) return;
    s.applying = true;
    $("syncConfirm").disabled = $("compareClose").disabled = true;
    try {
      const result = await catalog("sync-apply", {batch:s.plan.batch});
      updateSyncedPhotos(result);
      sessionStorage.setItem("picturekitLastSync", s.plan.batch);
      selected.clear(); selectionPhotos.clear(); showPage();
      $("catalogStatus").textContent = result.updates.length+(s.kind==="sync" ? "枚に同期しました" : "枚に適用しました")+(result.protected?"。変更済み "+result.protected+"枚を保持":"");
      compareDialog.close();
    } finally { s.applying=false; $("compareClose").disabled=false; $("syncConfirm").disabled=false; controls(); }
  });
  bind("catalogSyncUndo", () => task(async () => {
    stashCurrent(); await recipeWrites;
    const result = await catalog("sync-undo", {batch:sessionStorage.getItem("picturekitLastSync")});
    updateSyncedPhotos(result); sessionStorage.removeItem("picturekitLastSync");
    $("catalogStatus").textContent="同期を取り消しました"+(result.protected?"。後から変更した "+result.protected+"項目を保持":"");
  }));

  let comparison = null;
  const proofReferences = new WeakMap();
  const compareDialog = $("compareDialog");
  const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

  function canvasSize(canvas) {
    const rect = canvas.getBoundingClientRect();
    return {w: Math.max(1, Math.round(rect.width * devicePixelRatio)),
            h: Math.max(1, Math.round(rect.height * devicePixelRatio))};
  }

  function viewport(s, pane) {
    const {w, h} = canvasSize(pane.canvas);
    const width = Math.min(w, pane.width), height = Math.min(h, pane.height);
    return {x: clamp(Math.round(s.x * pane.width - width/2), 0, pane.width - width),
            y: clamp(Math.round(s.y * pane.height - height/2), 0, pane.height - height),
            width, height};
  }

  async function paint(s, pane, version) {
    const {canvas} = pane, {w, h} = canvasSize(canvas);
    const clipWhite = s.kind === "area" && !pane.baseline && $("areaWhites").checked;
    const clipBlack = s.kind === "area" && !pane.baseline && $("areaBlacks").checked;
    const viewKey = [s.mode, w, h, s.x, s.y, clipWhite, clipBlack].join("/");
    const content = pane.external || pane.settings;
    if (pane.lastContent === content && pane.viewKey === viewKey) return;
    // Draw into a back buffer so an older tile response cannot cover a newer location.
    const back = document.createElement("canvas");
    back.width = w; back.height = h;
    const ctx = back.getContext("2d");
    let left = 0, top = 0;
    if (s.mode === "fit") {
      const scale = Math.min(w/pane.width, h/pane.height);
      const dw = pane.width * scale, dh = pane.height * scale;
      pane.fit = {x: (w-dw)/2, y: (h-dh)/2, w: dw, h: dh};
      if (!pane.external && pane.previewSettings !== pane.settings) {
        const request = pane.settings;
        const response = await post("render-preview", {...request, token:pane.token, transient:true});
        const next = await createImageBitmap(await response.blob());
        if (comparison !== s || request !== pane.settings) { next.close(); return; }
        pane.preview?.close(); pane.preview = next; pane.previewSettings = request;
      }
      ctx.drawImage(pane.external || pane.preview, pane.fit.x, pane.fit.y, dw, dh);
    } else {
      const v = viewport(s, pane);
      left = v.x; top = v.y;
      const dx = Math.floor((w-v.width)/2), dy = Math.floor((h-v.height)/2);
      if (pane.external) {
        const rx = pane.external.width / pane.width, ry = pane.external.height / pane.height;
        ctx.drawImage(pane.external, v.x*rx, v.y*ry, v.width*rx, v.height*ry, dx, dy, v.width, v.height);
      } else for (let y=0; y<v.height; y+=2048) {
        for (let x=0; x<v.width; x+=2048) {
          if (comparison !== s || version !== s.version) return;
          const tile = {x: v.x+x, y: v.y+y, width: Math.min(2048,v.width-x), height: Math.min(2048,v.height-y)};
          const response = await post("render-tile", {...pane.settings, token: pane.token, transient: true, viewport: tile});
          const bitmap = await createImageBitmap(await response.blob());
          ctx.drawImage(bitmap, dx+x, dy+y); bitmap.close();
        }
      }
    }
    if (comparison !== s || version !== s.version) return;
    if (clipWhite || clipBlack) {
      const pixels = ctx.getImageData(0, 0, w, h), rgb = pixels.data;
      for (let i=0; i<rgb.length; i+=4) {
        if (!rgb[i+3]) continue;
        const max = Math.max(rgb[i], rgb[i+1], rgb[i+2]);
        if (clipWhite && max === 255) { rgb[i]=255; rgb[i+1]=0; rgb[i+2]=48; }
        else if (clipBlack && max === 0) { rgb[i]=0; rgb[i+1]=96; rgb[i+2]=255; }
      }
      ctx.putImageData(pixels, 0, 0);
    }
    pane.lastContent = content; pane.viewKey = viewKey;
    canvas.width = w; canvas.height = h;
    canvas.getContext("2d").drawImage(back, 0, 0);
    canvas.dataset.x = left; canvas.dataset.y = top; canvas.dataset.mode = s.mode;
  }

  function redraw(s) {
    if (comparison !== s || !s.ready) return;
    ++s.version;
    if (s.plan || s.kind === "match") $("syncConfirm").disabled = true;
    compareDialog.dataset.mode = s.mode;
    $("compareFit").setAttribute("aria-pressed", s.mode === "fit");
    $("compareDetail").setAttribute("aria-pressed", s.mode === "detail");
    if (s.drawing) return;
    s.drawing = (async () => {
      let version;
      do {
        version = s.version;
        // Retain ownership of both requests even when only one pane fails.
        const results = await Promise.allSettled(s.panes.map(pane => paint(s, pane, version)));
        if (comparison !== s) return;
        const error = results.find(r => r.status === "rejected");
        if (!s.applying && version===s.version && s.plan)
          $("syncConfirm").disabled = Boolean(error) || (s.kind==="match" && $("matchBefore").checked);
        if (s.kind==="match" && version===s.version) positionMatchPins(s);
        if (s.kind === "area" && version === s.version) {
          positionLens(s); positionPins(s);
          if (!error) updatePinReadings(s);
        }
        if (version === s.version) $("compareStatus").textContent = error ? friendly(error.reason) :
          s.kind === "match" ? "各写真の指定位置を中心に、最大5×5画素を測定します。" :
          s.kind === "area" ? ($("areaShow").checked ? "枠内は" + s.referenceLabel + "、枠外は編集後。枠をドラッグして移動できます。" : "画像全体に編集後を表示しています。") :
          s.mode === "fit" ? "写真の見たい位置を押すと、2枚を等倍表示します。" :
          "左右どちらの写真もドラッグまたは矢印キーで移動できます。";
      } while (comparison === s && version !== s.version);
    })().finally(() => { s.drawing = null; });
  }

  function comparePane(s, spec) {
    const {photo} = spec;
    const pane = {...spec};
    const wrapper = document.createElement("section");
    wrapper.className = "compare-pane";
    const name = document.createElement("h3");
    name.textContent = spec.label || photo?.label || spec.data.name; name.title = photo?.path || name.textContent;
    const canvas = pane.canvas = document.createElement("canvas");
    canvas.tabIndex = 0; canvas.setAttribute("aria-label", name.textContent + "の比較画像");
    wrapper.append(name, canvas);
    if (s.kind === "catalog" && photo) { pane.fields = reviewFields(photo); wrapper.append(pane.fields); }
    $("comparePanes").append(wrapper);
    let drag = null;
    canvas.onpointerdown = e => {
      if (!s.ready || e.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      if (s.kind === "match") {
        if (s.solving || s.applying) return;
        const box = visibleImage(s, pane);
        const dx = (e.clientX-box.left)/box.width, dy = (e.clientY-box.top)/box.height;
        if (dx<0 || dx>=1 || dy<0 || dy>=1) return;
        pane.point = [(box.x+dx*box.w)/pane.width, (box.y+dy*box.h)/pane.height];
        resetMatch(s);
        return;
      }
      if (s.mode === "fit") {
        const f = pane.fit;
        if (!f) return;
        const x = ((e.clientX-rect.left)*canvas.width/rect.width - f.x)/f.w;
        const y = ((e.clientY-rect.top)*canvas.height/rect.height - f.y)/f.h;
        if (x<0 || x>1 || y<0 || y>1) return;
        s.x=x; s.y=y; s.mode="detail"; redraw(s); return;
      }
      const v = viewport(s, pane);
      drag = {x: e.clientX, y: e.clientY, cx: (v.x+v.width/2)/pane.width, cy: (v.y+v.height/2)/pane.height};
      canvas.setPointerCapture(e.pointerId);
    };
    canvas.onpointermove = e => {
      if (!drag) return;
      s.x = clamp(drag.cx-(e.clientX-drag.x)*devicePixelRatio/pane.width,0,1);
      s.y = clamp(drag.cy-(e.clientY-drag.y)*devicePixelRatio/pane.height,0,1);
      redraw(s);
    };
    canvas.onlostpointercapture = () => { drag = null; };
    canvas.onkeydown = e => {
      if (!s.ready) return;
      if (["Enter"," "].includes(e.key)) s.mode = s.mode === "fit" ? "detail" : "fit";
      else {
        if (s.mode !== "detail") return;
        const v = viewport(s, pane);
        const step = e.shiftKey ? 128 : 32;
        if (e.key === "ArrowRight" || e.key === "ArrowLeft")
          s.x = clamp((v.x+v.width/2+(e.key === "ArrowRight" ? step : -step))/pane.width,0,1);
        else if (e.key === "ArrowDown" || e.key === "ArrowUp")
          s.y = clamp((v.y+v.height/2+(e.key === "ArrowDown" ? step : -step))/pane.height,0,1);
        else return;
      }
      e.preventDefault(); redraw(s);
    };
    return pane;
  }

  bind("focusStack",()=>task(async()=>{
    stashCurrent();await recipeWrites;
    const owned=[],frames=[];
    try {
      for(const ref of selectionTargets()){
        let data=ref.token?photos.find(p=>p.token===ref.token):
          photos.find(p=>!p.offline&&!p.project&&p.fingerprint===ref.fingerprint);
        if(!data){data=await catalog("open",ref);owned.push(data.token);}
        const recipe=data.token===token?settings():data.recipe||{};
        const base=defaultRecipeFor(data);
        if(recipe.curve&&!recipe.curves)delete base.curves;
        frames.push({...base,...recipe,token:data.token});
      }
      $("catalogStatus").textContent=frames.length+"枚を位置合わせして深度合成しています…";
      const data=await (await post("focus-stack",{frames})).json();
      addOpenedPhoto(data);dialog.close();selectPhoto(photos.length-1);
    }finally{
      await Promise.allSettled(owned.map(token=>post("close",{token})));
    }
  }));

  bind("catalogCompare", () => {
    if ($("catalogCompare").disabled) return;
    startComparison("catalog", selectedSpecs(), "2枚の比較");
  });
  bind("catalogMatch", () => {
    const specs = selectedSpecs().map((spec,i)=>({...spec,label:(i===0?"基準　":"適用先　")+(spec.photo?.label||spec.data.name)}));
    startComparison("match", specs, "明るさ・ホワイトバランス合わせ");
  });

  function positionMatchPins(s) {
    const host = $("comparePanes"), rect = host.getBoundingClientRect();
    host.querySelectorAll(".color-pin").forEach(el => el.remove());
    for (const pane of s.panes) {
      if (!pane.point) continue;
      const box = visibleImage(s,pane);
      const x = (pane.point[0]*pane.width-box.x)/box.w, y = (pane.point[1]*pane.height-box.y)/box.h;
      if (x<0 || x>=1 || y<0 || y>=1) continue;
      const mark = document.createElement("span");
      mark.className = "color-pin"; mark.textContent = "+";
      mark.style.left = (box.left-rect.left+x*box.width)+"px";
      mark.style.top = (box.top-rect.top+y*box.height)+"px";
      host.append(mark);
    }
  }
  function resetMatch(s) {
    if (s.plan) catalog("sync-discard",{batch:s.plan.batch}).catch(()=>{});
    s.plan = null;
    $("matchBefore").checked = false; $("matchBefore").disabled = true;
    $("matchInfo").textContent = "";
    for (const [i,p] of s.panes.entries()) {
      p.settings = p.initial;
      p.canvas.previousElementSibling.textContent = (i===s.refIndex ? "基準　" : "適用先　")+(p.photo?.label||p.data.name);
    }
    $("matchPropose").disabled = !s.panes.every(p => p.point);
    redraw(s);
  }
  bind("matchSwap", () => {
    const s = comparison;
    if (!s?.ready || s.solving || s.applying) return;
    s.refIndex = 1-s.refIndex; resetMatch(s);
  });
  bind("matchPropose", async () => {
    const s = comparison;
    if (!s?.ready || s.solving || s.applying || !s.panes.every(p => p.point)) return;
    resetMatch(s);
    $("matchPropose").disabled = true;
    $("matchInfo").textContent = "補正を計算しています…";
    const target = s.panes[1-s.refIndex];
    const spec = p => ({token:p.token, settings:p.initial, point:p.point});
    s.solving = catalog("match-plan",{reference:spec(s.panes[s.refIndex]),target:spec(target)});
    try {
      const plan = await s.solving;
      if (comparison!==s) {
        if (plan.batch) await catalog("sync-discard",{batch:plan.batch});
        return;
      }
      const rgb = a => a.map(Math.round).join(", ");
      $("matchInfo").textContent = "基準 ("+rgb(plan.referenceRGB)+")　適用先 ("+rgb(plan.beforeRGB)+") → ("+rgb(plan.afterRGB)+")";
      if (plan.count) {
        s.plan = plan; target.proposed = {...target.initial,...plan.values};
        target.settings = target.proposed; $("matchBefore").disabled = false;
        $("matchInfo").textContent += "　露出 "+plan.values.exposure+" EV ／ 色温度 "+plan.values.temperature+" ／ 色かぶり "+plan.values.tint;
      } else $("matchInfo").textContent += "　これ以上近づく補正はありません";
      redraw(s);
    } catch (error) {
      if (comparison===s) $("matchInfo").textContent = friendly(error);
    } finally {
      s.solving = null;
      if (comparison===s) $("matchPropose").disabled = false;
    }
  });
  bind("matchBefore", () => {
    const s = comparison;
    if (!s?.plan || s.applying) return;
    const p = s.panes[1-s.refIndex];
    p.settings = $("matchBefore").checked ? p.initial : p.proposed;
    redraw(s);
  }, "change");
  function startComparison(kind, specs, title, plan=null) {
    if (comparison && !compareDialog.open) finishComparison(comparison);
    if (comparison) return;
    const s = comparison = {kind,plan,refIndex:0,panes:[],owned:[],mode:"fit",x:.5,y:.5,version:0,lensX:.5,lensY:.5};
    compareDialog.dataset.kind = kind;
    $("areaTools").hidden = kind !== "area"; $("areaTools").disabled = true;
    $("comparePanes").classList.remove("hide-reference");
    $("comparePanes").classList.toggle("area-mode", kind==="area");
    $("areaSizeLabel").hidden = kind !== "area";
    $("matchTools").hidden = kind !== "match";
    $("matchPropose").disabled = $("matchBefore").disabled = true;
    $("matchBefore").checked = false; $("matchInfo").textContent = "";
    $("syncConfirm").textContent = kind === "sync" ? "同期を適用" : "補正を適用";
    $("syncConfirm").hidden = !plan && kind !== "match"; $("syncConfirm").disabled=true;
    $("compareDetail").textContent = specs.some(p=>p.data?.offline) ? "仮画像等倍" : "等倍";
    $("compareTitle").textContent = title;
    $("comparePanes").replaceChildren(); compareDialog.showModal();
    $("compareStatus").textContent = "写真を展開しています…";
    $("compareFit").disabled = $("compareDetail").disabled = true;
    for (const spec of specs) s.panes.push(comparePane(s, spec));
    if (kind==="area") installLens(s);
    s.setup = (async () => {
      stashCurrent(); await recipeWrites;
      const opened = new Map();
      for (const pane of s.panes) {
        if (comparison !== s) return;
        const photo = pane.photo;
        let data = pane.data || opened.get(photo?.id) || photos.find(p => !p.project && p.fingerprint === photo?.fingerprint);
        if (!data) {
          data = await catalog("open", {id:photo.id, fingerprint:photo.fingerprint, allowOffline:true});
          s.owned.push(data.token); opened.set(photo.id,data);
        }
        if (comparison !== s) return;
        if (photo && data.fingerprint !== photo.fingerprint) throw Error("元写真が変わりました。フォルダを再走査してください");
        pane.token = data.token;
        const base = defaultRecipeFor(data);
        const recipe = pane.snapshot || data.recipe;
        if (recipe?.curve && !recipe.curves) delete base.curves;
        pane.settings = {...base, ...recipe, ...pane.patch};
        pane.initial = pane.settings;
        if (pane.baseline) pane.settings = comparisonBaseline(data, pane.snapshot);
        if (pane.proof) {
          pane.external = await decodeProofRegion(pane.proof);
          pane.width = s.panes[0].width; pane.height = s.panes[0].height;
          pane.canvas.classList.add("export-reference");
          continue;
        }
        const response = await post("render-preview", {...pane.settings, token: data.token, transient: true});
        pane.width = Number(response.headers.get("X-Output-Width"));
        pane.height = Number(response.headers.get("X-Output-Height"));
        pane.preview = await createImageBitmap(await response.blob());
        pane.previewSettings = pane.settings;
      }
      if (comparison !== s) return;
      if (kind === "area") {
        const data = s.panes[0].data;
        const saved = await catalog("variants", {token:data.token});
        if (comparison !== s) return;
        configureArea(s, saved.variants);
      }
      s.ready = true;
      $("compareFit").disabled = $("compareDetail").disabled = false;
      s.observer = new ResizeObserver(() => redraw(s));
      s.panes.forEach(p => s.observer.observe(p.canvas));
      redraw(s);
    })().catch(error => {
      if (comparison === s) { compareDialog.close(); (dialog.open ? $("catalogStatus") : $("variantsDialog").open ? $("variantStatus") : $("status")).textContent = friendly(error); }
    });
  }
  bind("compareFit", () => { comparison.mode = "fit"; redraw(comparison); });
  bind("compareDetail", () => { comparison.mode = "detail"; redraw(comparison); });
  bind("compareClose", () => compareDialog.close());
  compareDialog.addEventListener("close", () => {
    if (!compareDialog.open && comparison) finishComparison(comparison);
  });
  async function finishComparison(s) {
    comparison = null; s.observer?.disconnect();
    clearTimeout(s.editTimer); s.referenceAbort?.abort();
    if (s.kind === "area" && s.edited) { recordHistory(); scheduleRender(); }
    await Promise.allSettled([s.setup, s.drawing, s.solving]);
    if (s.plan) await catalog("sync-discard",{batch:s.plan.batch}).catch(()=>{});
    for (const pane of s.panes) { pane.preview?.close(); pane.external?.close(); }
    await Promise.allSettled(s.owned.map(token => post("close", {token})));
  }
  // Keep editor shortcuts such as the numeric rating keys out of both modal dialogs.
  compareDialog.addEventListener("cancel", e => { if (comparison?.applying) e.preventDefault(); });
  for (const modal of [dialog, compareDialog, $("variantsDialog")]) modal.addEventListener("keydown", e => e.stopPropagation());
  window.addEventListener("pagehide", () => {
    for (const token of comparison?.owned || []) navigator.sendBeacon("/api/close", JSON.stringify({token}));
  });

  function comparisonBaseline(data, current) {
    const base = defaultRecipeFor(data);
    // Align the same original pixels even after cropping, rotating or lens correction.
    Object.assign(base, framing(current));
    base.cameraProfile = data.profiles?.includes("PictureKit Standard") ? "PictureKit Standard" : "";
    return base;
  }

  function positionLens(s) {
    if (!s.ready || comparison!==s) return;
    const pane=s.panes[0], canvas=pane.canvas, rect=canvas.getBoundingClientRect();
    const host=$("comparePanes").getBoundingClientRect();
    const fit=s.mode==="fit" ? pane.fit : {x:Math.max(0,(canvas.width-pane.width)/2),y:Math.max(0,(canvas.height-pane.height)/2),
      w:Math.min(canvas.width,pane.width),h:Math.min(canvas.height,pane.height)};
    if (!fit || !rect.width || !canvas.width) return;
    const sx=rect.width/canvas.width, sy=rect.height/canvas.height;
    const box={x:fit.x*sx,y:fit.y*sy,w:fit.w*sx,h:fit.h*sy};
    const ratio=Number($("areaSize").value)/100, w=box.w*ratio, h=box.h*ratio;
    const x=box.x+(box.w-w)*s.lensX, y=box.y+(box.h-h)*s.lensY;
    s.bounds={w:box.w-w,h:box.h-h};
    s.lens.style.left=(rect.left-host.left+x)+"px";s.lens.style.top=(rect.top-host.top+y)+"px";
    s.lens.style.width=w+"px";s.lens.style.height=h+"px";
    s.panes[1].canvas.style.clipPath="inset("+[y,rect.width-x-w,rect.height-y-h,x].map(v=>Math.max(0,v)+"px").join(" ")+")";
  }

  function installLens(s) {
    const lens=s.lens=document.createElement("div");
    lens.id="compareLens";lens.tabIndex=0;lens.setAttribute("aria-label","参照画像の比較枠。矢印キーで移動");
    $("comparePanes").append(lens);
    s.panes[1].canvas.style.clipPath="inset(50%)";s.panes[1].canvas.tabIndex=-1;
    let drag=null;
    lens.onpointerdown=e=>{
      if(e.button!==0 || !s.bounds)return;
      drag={x:e.clientX,y:e.clientY,cx:s.lensX,cy:s.lensY};lens.setPointerCapture(e.pointerId);
    };
    lens.onpointermove=e=>{
      if(!drag)return;
      s.lensX=clamp(drag.cx+(e.clientX-drag.x)/Math.max(1,s.bounds.w),0,1);
      s.lensY=clamp(drag.cy+(e.clientY-drag.y)/Math.max(1,s.bounds.h),0,1);
      positionLens(s);
    };
    lens.onlostpointercapture=()=>{drag=null;};
    lens.onkeydown=e=>{
      const delta={ArrowLeft:[-.04,0],ArrowRight:[.04,0],ArrowUp:[0,-.04],ArrowDown:[0,.04]}[e.key];
      if(delta){e.preventDefault();s.lensX=clamp(s.lensX+delta[0],0,1);s.lensY=clamp(s.lensY+delta[1],0,1);positionLens(s);}
    };
  }
  $("areaSize").oninput=()=>{if(comparison?.kind==="area")positionLens(comparison);};
  function currentPhoto() {
    const p=photos[photoIndex];
    if(!p || p.token!==readyPhotoToken)throw Error("先に写真を開いてください");
    return p;
  }
  const geometryKeys = ["angle","cropAspect","cropRect","cropZoom","cropX","cropY","straighten","lensProfile","lensAmount"];
  function framing(recipe) {
    return Object.fromEntries(geometryKeys.filter(k => k in recipe).map(k => [k, recipe[k]]));
  }

  function decodeProofRegion(ref) {
    return ref.region ? createImageBitmap(ref.blob,...ref.region) : createImageBitmap(ref.blob);
  }

  function matchingProof(photo, recipe) {
    const ref = proofReferences.get(photo);
    return ref && ref.framing === JSON.stringify(framing(recipe)) ? ref : null;
  }

  function visibleImage(s, pane=s.panes[0]) {
    const canvas = pane.canvas, rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / canvas.width, scaleY = rect.height / canvas.height;
    if (s.mode === "fit" && pane.fit) {
      const f = pane.fit;
      return {left:rect.left + f.x*scaleX, top:rect.top + f.y*scaleY,
        width:f.w*scaleX, height:f.h*scaleY, x:0, y:0, w:pane.width, h:pane.height};
    }
    const v = viewport(s, pane);
    return {left:rect.left + Math.floor((canvas.width-v.width)/2)*scaleX, top:rect.top + Math.floor((canvas.height-v.height)/2)*scaleY,
      width:v.width*scaleX, height:v.height*scaleY, x:v.x, y:v.y, w:v.width, h:v.height};
  }

  function positionPins(s) {
    const pane = s.panes[0], host = $("comparePanes"), rect = host.getBoundingClientRect(), box = visibleImage(s);
    host.querySelectorAll(".color-pin").forEach(el => el.remove());
    s.pins.forEach(([x,y], i) => {
      const dx = (x*pane.width-box.x)/box.w, dy = (y*pane.height-box.y)/box.h;
      if (dx<0 || dx>=1 || dy<0 || dy>=1) return;
      const mark = document.createElement("span");
      mark.className = "color-pin"; mark.textContent = i+1;
      mark.style.left = (box.left-rect.left+dx*box.width)+"px";
      mark.style.top = (box.top-rect.top+dy*box.height)+"px";
      host.append(mark);
    });
  }

  async function readColor(pane, point) {
    const cx = Math.min(pane.width-1, Math.floor(point[0]*pane.width));
    const cy = Math.min(pane.height-1, Math.floor(point[1]*pane.height));
    const x = Math.max(0,cx-2), y = Math.max(0,cy-2);
    const width = Math.min(pane.width,cx+3)-x, height = Math.min(pane.height,cy+3)-y;
    const tile = document.createElement("canvas"); tile.width=width; tile.height=height;
    const ctx = tile.getContext("2d");
    if (pane.external) {
      const rx = pane.external.width/pane.width, ry = pane.external.height/pane.height;
      ctx.drawImage(pane.external,x*rx,y*ry,width*rx,height*ry,0,0,width,height);
    } else {
      const response = await post("render-tile", {...pane.settings,token:pane.token,transient:true,viewport:{x,y,width,height}});
      const pixels = await createImageBitmap(await response.blob());
      ctx.drawImage(pixels,0,0); pixels.close();
    }
    const data = ctx.getImageData(0,0,width,height).data, sum = [0,0,0];
    let weight = 0;
    for (let i=0; i<data.length; i+=4) {
      weight += data[i+3];
      for (let c=0; c<3; c++) sum[c] += data[i+c] * data[i+3];
    }
    return weight ? sum.map(v => Math.round(v/weight)).join(", ") : "透明";
  }

  function updatePinReadings(s) {
    if (s.sampling) { s.sampleAgain=true; return; }
    if (!s.pins.length) { $("pinReadings").replaceChildren(); return; }
    const signature = JSON.stringify(s.pins);
    const values = s.panes.map(p => p.external || p.settings);
    if (s.sampleKey===signature && values.every((v,i)=>v===s.sampleSources?.[i])) return;
    const points = s.pins.slice();
    s.sampling = true;
    (async () => {
      const readings = [];
      for (const [i,pane] of s.panes.entries()) {
        const cached = pane.sampleCache;
        if (cached?.source === values[i] && cached.key === signature) readings.push(cached.rows);
        else {
          const rows = [];
          for (const point of points) {
            if (comparison!==s || values[i] !== (pane.external || pane.settings)) return;
            rows.push(await readColor(pane,point));
          }
          pane.sampleCache = {key:signature,source:values[i],rows}; readings.push(rows);
        }
      }
      if (comparison!==s || signature!==JSON.stringify(s.pins) || values.some((v,i)=>v!==(s.panes[i].external || s.panes[i].settings))) return;
      s.sampleKey=signature; s.sampleSources=values;
      $("pinReadings").replaceChildren(...points.map((_,i)=>{
        const row=document.createElement("span"), remove=document.createElement("button");
        row.textContent=(i+1)+"　参照 ("+readings[1][i]+") → 編集 ("+readings[0][i]+")";
        remove.textContent="×"; remove.setAttribute("aria-label","測定点"+(i+1)+"を削除");
        remove.onclick=()=>{s.pins.splice(i,1); pinsChanged(s);};
        row.append(remove); return row;
      }));
    })().catch(e=>{if(comparison===s)$("pinHint").textContent=friendly(e);}).finally(()=>{
      s.sampling=false;
      if(comparison===s && s.sampleAgain){s.sampleAgain=false; updatePinReadings(s);}
    });
  }
  function pinsChanged(s) {
    s.sampleKey=null;
    try {localStorage.setItem(s.pinKey,JSON.stringify(s.pins));} catch {}
    positionPins(s); updatePinReadings(s);
  }
  $("pinAdd").onclick=()=>{
    const active=$("pinAdd").getAttribute("aria-pressed")!=="true";
    $("pinAdd").setAttribute("aria-pressed",active);
    $("pinHint").textContent=active?"画像上の測りたい位置を押してください":"";
  };
  $("comparePanes").addEventListener("pointerdown",e=>{
    const s=comparison;
    if(s?.kind!=="area" || !s.ready || e.button!==0 || $("pinAdd").getAttribute("aria-pressed")!=="true")return;
    e.stopPropagation();e.preventDefault();
    const box=visibleImage(s), pane=s.panes[0];
    const dx=(e.clientX-box.left)/box.width, dy=(e.clientY-box.top)/box.height;
    if(dx<0 || dx>=1 || dy<0 || dy>=1)return;
    if(s.pins.length<8) {
      s.pins.push([(box.x+dx*box.w)/pane.width,(box.y+dy*box.h)/pane.height]);pinsChanged(s);
      $("pinHint").textContent="5×5画素の平均RGB";
    } else $("pinHint").textContent="測定点は8点までです";
    $("pinAdd").setAttribute("aria-pressed","false");
  },true);

  function configureArea(s, saved) {
    const edit = s.panes[0], input = $("areaReference");
    s.pinKey="picturekitPins:"+edit.data.fingerprint+":"+JSON.stringify(framing(edit.settings));
    s.pins=[];
    try { s.pins=(JSON.parse(localStorage.getItem(s.pinKey))||[]).filter(p=>Array.isArray(p)&&p.length===2&&p.every(v=>Number.isFinite(v)&&v>=0&&v<1)).slice(0,8); } catch {}
    $("pinAdd").setAttribute("aria-pressed","false");$("pinHint").textContent="5×5画素の平均RGB";$("pinReadings").replaceChildren();
    s.variants = saved; s.referenceLabel = "基準現像"; s.activeReference = "base";
    input.replaceChildren(new Option("基準現像", "base"));
    const ref = matchingProof(edit.data, edit.snapshot);
    if (ref) input.add(new Option(ref.label, "proof"));
    if (s.panes[1].proof) {
      input.value = s.activeReference = "proof";
      s.referenceLabel = ref.label;
    }
    $("areaReproof").hidden = s.activeReference !== "proof";
    if (edit.data.pair && !edit.data.offline) input.add(new Option((edit.data.pair.edited ? "ペアJPEG（現像書き出し）　" : "ペアJPEG　") + edit.data.pair.path.split("/").pop(), "paired"));
    if (!edit.data.offline && /\.(pef|dng|arw)$/i.test(edit.data.name)) input.add(new Option("カメラ内プレビュー", "camera"));
    for (const name of Object.keys(saved)) input.add(new Option("別案　" + name, "variant:" + name));
    input.add(new Option("画像ファイル（Lightroomなど）", "file"));
    $("areaMessage").textContent = ""; $("areaFile").value = ""; $("areaFramed").checked = false;
    $("areaFileLabel").hidden = $("areaFramedLabel").hidden = true;
    $("areaSliders").replaceChildren();
    for (const [key, label] of [["exposure","露出（EV）"],["highlights","ハイライト"],["shadows","シャドウ"],["temperature","色温度"],["tint","色かぶり"]]) {
      const source = $(key), slider = document.createElement("input"), value = document.createElement("output");
      const row = document.createElement("label");
      slider.type = "range"; slider.min = source.min; slider.max = source.max; slider.step = source.step || "1";
      slider.id = "area-" + key; slider.value = edit.settings[key]; value.value = slider.value;
      row.append(label, value, slider); $("areaSliders").append(row);
      slider.oninput = () => {
        if (s !== comparison || edit.token !== readyPhotoToken) return;
        value.value = slider.value;
        if (maskIndex >= 0 && globalStash) globalStash[key] = +slider.value;
        else source.value = slider.value;
        updateLabels(); s.edited = true;
        edit.settings = {...edit.settings, [key]:+slider.value};
        clearTimeout(s.editTimer); s.editTimer = setTimeout(() => redraw(s), 100);
      };
    }
    $("areaTools").disabled = false;
  }

  async function switchReference() {
    const s = comparison;
    if (s?.kind !== "area" || !s.ready) return;
    const pane = s.panes[1], select = $("areaReference"), choice = select.value;
    s.referenceAbort?.abort();
    const controller = s.referenceAbort = new AbortController();
    const file = $("areaFile").files[0], isFile = choice === "file";
    $("areaFileLabel").hidden = $("areaFramedLabel").hidden = !isFile;
    if (isFile && !file) { $("areaMessage").textContent = "参照する同じカットの画像を選んでください"; return; }
    $("areaMessage").textContent = "参照を読み込んでいます…";
    const geometry = framing(pane.snapshot);
    let bitmap, label, recipe;
    try {
      if (choice === "proof") {
        const ref = matchingProof(pane.data, pane.snapshot);
        if (!ref) throw Error("同じ構図の書き出しを選んでください");
        bitmap = await decodeProofRegion(ref);
        label = ref.label;
      } else if (isFile || choice === "camera" || choice === "paired") {
        const params = new URLSearchParams({...geometry, token:pane.token, source:choice, framed:$("areaFramed").checked ? "1" : "0"});
        if (choice === "paired") params.set("jpegFingerprint", pane.data.pair.fingerprint);
        const response = await fetch("/api/comparison-reference?" + params, {method:"POST", body:isFile ? file : new Blob([]),
          headers:{"Content-Type":"application/octet-stream"}, signal:controller.signal});
        if (!response.ok) throw Error((await response.json()).error);
        bitmap = await createImageBitmap(await response.blob());
        label = isFile ? file.name : choice === "paired" ? "ペアJPEG" : "カメラ内プレビュー";
      } else {
        const name = choice.slice("variant:".length);
        recipe = choice === "base" ? comparisonBaseline(pane.data, pane.snapshot)
          : {...defaultRecipeFor(pane.data), ...s.variants[name], ...geometry};
        label = choice === "base" ? "基準現像" : name;
        // Validate and render before replacing the previous reference.
        const response = await post("render-preview", {...recipe, token:pane.token, transient:true});
        bitmap = await createImageBitmap(await response.blob());
      }
      if (comparison !== s || controller.signal.aborted) { bitmap.close(); return; }
      pane.external?.close(); pane.external = null;
      if (recipe) {
        pane.preview?.close(); pane.preview = bitmap;
        pane.settings = pane.previewSettings = recipe;
      } else pane.external = bitmap;
      pane.canvas.classList.toggle("export-reference", choice === "proof");
      $("areaReproof").hidden = choice !== "proof";
      s.referenceLabel = label; s.activeReference = choice;
      $("areaMessage").textContent = pane.external ? label + "　参照解像度 " + bitmap.width + "×" + bitmap.height : "";
      redraw(s);
    } catch (error) {
      if (comparison !== s || controller.signal.aborted) return;
      select.value = s.activeReference;
      $("areaFileLabel").hidden = $("areaFramedLabel").hidden = select.value !== "file" && !isFile;
      $("areaMessage").textContent = friendly(error) + "（枠内は" + s.referenceLabel + "）";
    }
  }
  for (const id of ["areaReference","areaFile","areaFramed"]) $(id).onchange = () => {
    if (id === "areaFile" || id === "areaFramed") $("areaReference").value="file";
    switchReference();
  };
  $("areaShow").onchange = () => {
    $("comparePanes").classList.toggle("hide-reference", !$("areaShow").checked);
    redraw(comparison);
  };
  for (const id of ["areaWhites","areaBlacks"]) $(id).onchange = () => redraw(comparison);
  function openArea(warnings, proof=null) {
    const data = currentPhoto(), snapshot = settings();
    startComparison("area", [{data,snapshot,label:"編集後"},{data,snapshot,baseline:true,label:"参照",proof}], data.name+"　部分比較");
    $("areaShow").checked = !warnings; $("areaWhites").checked = $("areaBlacks").checked = warnings;
    $("comparePanes").classList.toggle("hide-reference", warnings);
  }
  bind("rawAreaOpen", () => openArea(false));
  bind("rawClipOpen", () => openArea(true));
  bind("areaReproof", () => {
    const s = comparison;
    if (s?.activeReference !== "proof" || s.panes[0].data !== currentPhoto()) return;
    const ref = matchingProof(currentPhoto(), settings());
    if (!ref) return;
    compareDialog.close();
    finishComparison(s);
    return openExportView(ref);
  });

  const presetDialog = $("developPresetDialog");
  let developPresets = [], developGroups = [], presetRequest = 0;

  async function refreshDevelopPresets(request = {}, preferredName = "") {
    const generation = ++presetRequest;
    const data = await catalog("develop-presets", request);
    if (generation !== presetRequest) return;
    developGroups = data.groups;
    developPresets = data.presets;
    const manage = $("developManageList"), previous = manage.value;
    const options = developPresets.map(p => {
      const option = new Option(p.name, "user:" + p.id);
      option.title = developGroups.filter(g => p.groups.includes(g.id)).map(g => g.label).join("・");
      return option;
    });
    $("userDevelopOptions").replaceChildren(...options);
    const batch = $("batchPreset"), previousBatch = batch.value;
    batch.replaceChildren(new Option("プリセットを選択",""), ...developPresets.map(p => new Option(p.name,p.id)));
    batch.value = previousBatch;
    if (batch.selectedIndex<0) batch.selectedIndex=0;
    controls();
    manage.replaceChildren(...options.map(option => option.cloneNode(true)));
    const preferred = developPresets.find(p => p.name === preferredName);
    manage.value = preferred ? "user:" + preferred.id : previous;
    if (manage.selectedIndex < 0 && manage.length) manage.selectedIndex = 0;
    manage.disabled = $("developPresetDelete").disabled = !manage.length;
  }

  function showDevelopGroups(photo) {
    const recipe = photo ? settings() : {};
    const common = ["tone","curves","color","grading"];
    const boxes = developGroups.map(g => {
      const label = document.createElement("label"), box = document.createElement("input");
      box.type = "checkbox"; box.value = g.id;
      box.disabled = g.id === "profile" && !photo?.profiles?.length;
      box.checked = common.includes(g.id) || (g.id === "lut" ? Boolean(recipe.lut)
        : g.id !== "profile" && g.fields.some(k => k !== "wbModel" && typeof recipe[k] === "number" && recipe[k] !== (DEFAULTS[k] || 0)));
      label.append(box, document.createTextNode(" " + g.label));
      return label;
    });
    $("developGroupList").replaceChildren(...boxes);
    $("developPresetFields").disabled = !photo;
  }

  bind("developPresetOpen", async () => {
    presetDialog.showModal();
    $("developPresetStatus").textContent = "";
    $("developPresetFields").disabled = true;
    await refreshDevelopPresets();
    const p = photos[photoIndex];
    showDevelopGroups(p && p.token === readyPhotoToken ? p : null);
    if ($("developPresetFields").disabled) $("developPresetStatus").textContent = "補正を保存する写真を開いてください";
    else $("developPresetName").focus();
  });
  bind("developPresetClose", () => presetDialog.close());
  presetDialog.addEventListener("keydown", e => e.stopPropagation());

  bind("developPresetForm", async () => {
    currentPhoto();
    const groups = [...$("developGroupList").querySelectorAll("input:checked:not(:disabled)")].map(box => box.value);
    if (!groups.length) throw Error("保存する補正を1つ以上選んでください");
    const name = $("developPresetName").value.trim(), snapshot = settings();
    const keys = developGroups.filter(g => groups.includes(g.id)).flatMap(g => g.fields);
    const values = Object.fromEntries(keys.map(key => [key, snapshot[key]]));
    presetDialog.inert = true;
    try {
      await refreshDevelopPresets({action:"save", name, groups, values}, name);
      $("developPresetName").value = "";
      $("developPresetStatus").textContent = "「" + name + "」を保存しました";
    } finally { presetDialog.inert = false; }
  }, "submit");
  bind("developPresetDelete", async () => {
    const preset = developPresets.find(p => "user:" + p.id === $("developManageList").value);
    if (!preset) return;
    presetDialog.inert = true;
    try {
      await refreshDevelopPresets({action:"delete", id:preset.id});
      $("developPresetStatus").textContent = "「" + preset.name + "」を削除しました";
    } finally { presetDialog.inert = false; }
  });
  bind("preset", () => {
    const select = $("preset");
    if (!select.value.startsWith("user:")) return;
    const preset = developPresets.find(p => "user:" + p.id === select.value);
    select.value = "";
    const photo = currentPhoto();
    if (!preset) throw Error("現像プリセットを読み直してください");
    const patch = structuredClone(preset.values), skipped = [];
    if ("cameraProfile" in patch && (!photo.profiles?.length ||
        (patch.cameraProfile && !photo.profiles.includes(patch.cameraProfile)))) {
      skipped.push("カメラプロファイル"); delete patch.cameraProfile;
    }
    if (patch.lut && ![...$("lutSelect").options].some(o => o.value === patch.lut)) {
      skipped.push("3D LUT"); delete patch.lut; delete patch.lutAmount;
    }
    if (Object.keys(patch).length) {
      recordHistory();
      if (maskIndex >= 0) setScope(-1);
      applyRecipe({wbModel:WB_MODEL, ...patch}, {partial:true});
      recordHistory();
    }
    const status = Object.keys(patch).length ? "を適用しました" : "に適用できる補正がありません";
    $("status").textContent = "「" + preset.name + "」" + status +
      (skipped.length ? "。この写真で使えない項目　" + skipped.join("・") : "");
  }, "change");
  function loadDevelopMenu() {
    if (!presetDialog.open) refreshDevelopPresets().catch(error => { $("status").textContent = friendly(error); });
  }
  window.addEventListener("focus", loadDevelopMenu);
  loadDevelopMenu();

  async function svgLogoPNG(file) {
    const doc = new DOMParser().parseFromString(await file.text(),"image/svg+xml");
    const svg = doc.documentElement;
    if (svg.localName!=="svg" || svg.namespaceURI!=="http://www.w3.org/2000/svg" || doc.querySelector("parsererror"))
      throw Error("SVGを読み込めません");
    const vb = (svg.getAttribute("viewBox")||"").trim().split(/[\s,]+/).map(Number);
    const ratio = vb.length===4 && vb.every(Number.isFinite) && vb[2]>0 && vb[3]>0 ? vb[2]/vb[3] : 0;
    function pixels(attribute) {
      const match = (svg.getAttribute(attribute)||"").trim().match(/^([\d.]+)(px|pt|pc|in|cm|mm|q)?$/i);
      const units = {px:1,pt:96/72,pc:16,in:96,cm:96/2.54,mm:96/25.4,q:96/101.6};
      return match ? Number(match[1]) * units[(match[2]||"px").toLowerCase()] : 0;
    }
    const w = pixels("width"), h = pixels("height");
    const width = w || (ratio ? (h ? h*ratio : vb[2]) : 300);
    const height = h || (ratio ? width/ratio : 150);
    if (!(width>0 && height>0 && Number.isFinite(width+height))) throw Error("SVGの寸法を確認してください");
    const scale = 4096/Math.max(width,height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1,Math.round(width*scale)); canvas.height = Math.max(1,Math.round(height*scale));
    if (!ratio) svg.setAttribute("viewBox","0 0 "+width+" "+height);
    svg.setAttribute("width",canvas.width); svg.setAttribute("height",canvas.height);
    // Decode in the browser's static image context, detached from the editor document.
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)],{type:"image/svg+xml"}));
    try {
      const image = new Image(); image.src = url; await image.decode();
      canvas.getContext("2d").drawImage(image,0,0,canvas.width,canvas.height);
      const png = await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
      if (!png) throw Error("SVGを画像に変換できません");
      return png;
    } finally { URL.revokeObjectURL(url); }
  }

  bind("wmFile",async () => {
    const input = $("wmFile"), file = input.files[0]; if (!file) return;
    const photo = currentPhoto(), type = $("wmType").value, request = ++wmRequest;
    wmAsset = null; input.value=""; syncWatermarkUI();
    $("wmFileName").textContent = "読み込み中…";
    try {
      let body = file;
      if (type==="svg") body = await svgLogoPNG(file);
      else {
        const bytes = new Uint8Array(await file.slice(0,8).arrayBuffer());
        if (bytes.join(",")!=="137,80,78,71,13,10,26,10") throw Error("PNGファイルを選んでください");
      }
      if (request!==wmRequest || photo!==photos[photoIndex]) return;
      const response = await post("layer-asset?token="+encodeURIComponent(photo.token)+"&name=watermark.png",body,true);
      const asset = await response.json();
      if (request!==wmRequest || photo!==photos[photoIndex]) return;
      wmAsset = {assetId:asset.assetId,name:file.name};
      syncWatermarkUI(); recordHistory();
    } catch (error) {
      if (request===wmRequest) { syncWatermarkUI(); $("status").textContent=friendly(error); }
    }
  }, "change");

  const selectionSave = $("selectionPngSave"), selectionCopy = $("selectionPngCopy");
  const selectionStatus = $("selectionPngStatus");
  async function copyPng(makeBlob) {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      throw Error("このブラウザーでは画像をコピーできません。PNGをファイルとして保存できます");
    }
    // Safari requires write() during the click, before the PNG export has finished.
    const blob = makeBlob();
    try {
      async function write() {
        await navigator.clipboard.write([new ClipboardItem({"image/png":blob})]);
      }
      await Promise.all([blob, write()]);
    } catch (error) {
      if (error.name === "NotAllowedError") throw Error("画像のコピーが許可されませんでした。透過PNGとして保存できます");
      throw error;
    }
  }
  $("selectionPngMode").onchange = () => {
    $("selectionPngSize").hidden = $("selectionPngMode").value !== "fixed";
    selectionStatus.textContent = "";
  };
  async function exportSelection(copy) {
    const photo = currentPhoto(), selection = masks[maskIndex];
    if (!selection) { selectionStatus.textContent = "先に範囲を選択してください"; return; }
    if (selectionSave.disabled || selectionCopy.disabled) return;
    let frame = null;
    if ($("selectionPngMode").value === "fixed") {
      const width = $("selectionPngWidth").valueAsNumber, height = $("selectionPngHeight").valueAsNumber;
      if (![width,height].every(n=>Number.isInteger(n)&&n>=1&&n<=20000) || width*height>90000000) {
        selectionStatus.textContent = "各辺1〜20000px、合計9000万画素以内で指定してください";
        return;
      }
      frame = {width,height};
    }
    const stillSelected = () => photos[photoIndex]===photo && masks[maskIndex]===selection;
    async function selectionBlob() {
      const response = await post("selection-png",{...settings(),token:photo.token,maskIndex,selectionFrame:frame,transient:true});
      const blob = await response.blob();
      if (!stillSelected()) throw Error("選択範囲が変わりました");
      return blob;
    }
    selectionStatus.textContent = "";
    const button = copy ? selectionCopy : selectionSave;
    selectionCopy.disabled = selectionSave.disabled = true;
    setBusy(button,"PNGを作成中…");
    try {
      if (copy) {
        await copyPng(selectionBlob);
        if (stillSelected()) selectionStatus.textContent = "透過PNGをコピーしました";
      } else {
        const blob=await selectionBlob(), link=document.createElement("a"), url=URL.createObjectURL(blob);
        link.href=url;link.download=photo.name.replace(/\.[^.]+$/,"")+"_selection.png";
        link.click();setTimeout(()=>URL.revokeObjectURL(url),5000);
        selectionStatus.textContent=link.download+" を書き出しました";
      }
    } catch(error) {
      if(stillSelected()) selectionStatus.textContent=friendly(error);
    } finally {
      clearBusy(button);selectionSave.disabled=selectionCopy.disabled=false;
    }
  }
  bind("selectionPngSave", () => exportSelection(false));
  bind("selectionPngCopy", () => exportSelection(true));

  const framingDialog = $("framingDialog"), frameCanvas = $("frameCanvas");
  let framingSession = null;

  function rotatedRect(rect, angle) {
    const [l,t,r,b] = rect;
    switch ((angle+360)%360) {
      case 90: return [1-b,l,1-t,r];
      case 180: return [1-r,1-b,1-l,1-t];
      case 270: return [t,1-r,b,1-l];
      default: return rect.slice();
    }
  }

  function initialCrop(recipe, w, h) {
    if (recipe.cropAspect === "frame" && recipe.cropRect) return rotatedRect(recipe.cropRect,recipe.angle);
    const [a,b] = recipe.cropAspect.split(":").map(Number);
    const ratio = a && b ? a/b : w/h, zoom=1+(recipe.cropZoom||0)/100;
    const width=Math.min(1,ratio*h/w)/zoom, height=Math.min(1,w/(ratio*h))/zoom;
    const x=(1-width)*(100+recipe.cropX)/200, y=(1-height)*(100+recipe.cropY)/200;
    return rotatedRect([x,y,x+width,y+height],recipe.angle);
  }

  function frameDimensions() {
    const w=$("frameWidth").valueAsNumber,h=$("frameHeight").valueAsNumber;
    return [w,h].every(n=>Number.isInteger(n)&&n>=1&&n<=20000) && w*h<=90000000 ? [w,h] : null;
  }

  function cropRatio(s) {
    const choice=$("frameRatio").value;
    if(choice==="free")return null;
    const dims=choice==="pixels"?frameDimensions():choice.split(":").map(Number);
    return dims?dims[0]*s.height/(dims[1]*s.width):null;
  }

  function fitRatio(s) {
    const ratio=cropRatio(s);
    if(!ratio){if(s.ratioBase)s.rect=s.ratioBase.slice();return;}
    const [l,t,r,b]=s.ratioBase||s.rect,w=Math.min(r-l,(b-t)*ratio),h=w/ratio;
    s.rect=[(l+r-w)/2,(t+b-h)/2,(l+r+w)/2,(t+b+h)/2];
  }

  function drawFrame() {
    const s=framingSession;
    if(!s)return;
    const padding=s.mode==="canvas", px=padding||$("frameRatio").value==="pixels",dims=frameDimensions();
    $("frameRatioRow").hidden=padding;
    framingDialog.querySelectorAll(".frame-pixels").forEach(label=>label.hidden=!px);
    $("frameBgRow").hidden=!padding;$("frameColorRow").hidden=!padding||$("frameBg").value!=="color";
    $("frameApply").disabled=!s.bitmap||(px&&!dims);
    if(!s.bitmap)return;
    if(px&&!dims){$("frameStatus").textContent="各辺1〜20000px、合計9000万画素以内で指定してください";return;}
    const [width,height]=padding?dims:[s.width,s.height],scale=Math.min(1,1100/width,690/height);
    const w=frameCanvas.width=Math.max(1,Math.round(width*scale)),h=frameCanvas.height=Math.max(1,Math.round(height*scale));
    const ctx=frameCanvas.getContext("2d");
    if(padding){
      if($("frameBg").value!=="transparent"){
        ctx.fillStyle=$("frameBg").value==="white"?"#ffffff":$("frameColor").value;ctx.fillRect(0,0,w,h);
      }
      const fit=Math.min(1,width/s.width,height/s.height),iw=s.width*fit*scale,ih=s.height*fit*scale;
      ctx.drawImage(s.bitmap,(w-iw)/2,(h-ih)/2,iw,ih);
      $("frameStatus").textContent=width+" × "+height+" px（写真 "+Math.round(s.width*fit)+" × "+Math.round(s.height*fit)+" px）";
      return;
    }
    ctx.drawImage(s.bitmap,0,0,w,h);
    const [l,t,r,b]=s.rect, x=l*w,y=t*h,rw=(r-l)*w,rh=(b-t)*h;
    ctx.fillStyle="rgba(0,0,0,.55)";ctx.beginPath();ctx.rect(0,0,w,h);ctx.rect(x,y,rw,rh);ctx.fill("evenodd");
    ctx.strokeStyle="white";ctx.lineWidth=2;ctx.strokeRect(x,y,rw,rh);
    ctx.fillStyle="white";
    for(const xx of [l,(r+l)/2,r])for(const yy of [t,(b+t)/2,b]){
      if(xx!==(r+l)/2||yy!==(b+t)/2)ctx.fillRect(xx*w-4,yy*h-4,8,8);
    }
    $("frameStatus").textContent=Math.round((r-l)*s.width)+" × "+Math.round((b-t)*s.height)+" px　辺・四隅でサイズ変更、内側をドラッグして移動";
  }

  async function openFraming(mode) {
    const photo=currentPhoto(),recipe=settings(),padding=mode==="canvas";
    const s=framingSession={mode,photo,recipe,rect:[0,0,1,1]};
    $("framingTitle").textContent=padding?"書き出しに余白を追加":"写真上で切り抜く";
    $("frameReset").textContent=padding?"余白を解除":"写真全体に戻す";
    $("frameWidth").value=outputFrame?.width||outputW;$("frameHeight").value=outputFrame?.height||outputH;
    const bg=outputFrame?.background||"transparent";
    $("frameBg").value=bg==="transparent"?"transparent":bg==="#ffffff"?"white":"color";
    $("frameColor").value=bg.startsWith("#")?bg:"#eeeeee";
    $("frameRatio").value=outputFrame?.mode==="size"?"pixels":"free";
    $("frameStatus").textContent="写真を読み込んでいます…";frameCanvas.hidden=true;
    framingDialog.showModal();drawFrame();
    try{
      const source=padding?recipe:{...recipe,cropAspect:"original",cropZoom:0,masks:[],retouch:[],imageLayers:[],adjustmentLayers:[],pixelEdits:[],contentFills:[],liquifyEdits:[]};
      const response=await post("render-preview",{...source,token:photo.token,transient:true});
      const image=await createImageBitmap(await response.blob());
      if(framingSession!==s||!framingDialog.open){image.close();return;}
      s.bitmap=image;s.width=Number(response.headers.get("X-Output-Width"));s.height=Number(response.headers.get("X-Output-Height"));
      if(!padding){s.rect=initialCrop(recipe,fullW,fullH);s.ratioBase=s.rect.slice();fitRatio(s);}
      else if(!outputFrame){$("frameWidth").value=$("frameHeight").value=Math.max(s.width,s.height);}
      frameCanvas.hidden=false;drawFrame();
    }catch(e){if(framingSession===s)$("frameStatus").textContent=friendly(e);}
  }

  function framePoint(e) {
    const box=frameCanvas.getBoundingClientRect();
    return [clamp((e.clientX-box.left)/box.width,0,1),clamp((e.clientY-box.top)/box.height,0,1)];
  }
  frameCanvas.onpointerdown=e=>{
    const s=framingSession;if(!s?.bitmap||s.mode!=="crop"||e.button!==0||s.drag)return;
    const [x,y]=framePoint(e),[l,t,r,b]=s.rect,box=frameCanvas.getBoundingClientRect();
    const nearX=Math.min(.4*(r-l),12/box.width),nearY=Math.min(.4*(b-t),12/box.height);
    const horizontal=Math.abs(x-l)<=nearX?-1:Math.abs(x-r)<=nearX?1:0;
    const vertical=Math.abs(y-t)<=nearY?-1:Math.abs(y-b)<=nearY?1:0;
    const outside=x<l-nearX||x>r+nearX||y<t-nearY||y>b+nearY;
    s.drag={id:e.pointerId,x,y,rect:s.rect.slice(),horizontal,vertical,outside};
    frameCanvas.setPointerCapture(e.pointerId);e.preventDefault();
  };
  frameCanvas.onpointermove=e=>{
    const s=framingSession,d=s?.drag;if(!d||d.id!==e.pointerId)return;
    const [x,y]=framePoint(e),[l,t,r,b]=d.rect,ratio=cropRatio(s);
    if(!d.horizontal&&!d.vertical&&!d.outside){
      const dx=clamp(x-d.x,-l,1-r),dy=clamp(y-d.y,-t,1-b);s.rect=[l+dx,t+dy,r+dx,b+dy];
    }else{
      const sx=d.outside?(x>=d.x?1:-1):d.horizontal,sy=d.outside?(y>=d.y?1:-1):d.vertical;
      const ax=d.outside?d.x:sx>0?l:sx<0?r:(l+r)/2,ay=d.outside?d.y:sy>0?t:sy<0?b:(t+b)/2;
      const mx=sx>0?1-ax:sx<0?ax:2*Math.min(ax,1-ax),my=sy>0?1-ay:sy<0?ay:2*Math.min(ay,1-ay);
      let w=sx?clamp(sx*(x-ax),1/s.width,mx):r-l,h=sy?clamp(sy*(y-ay),1/s.height,my):b-t;
      if(ratio){w=Math.min(mx,my*ratio,sx&&sy?Math.max(w,h*ratio):sx?w:h*ratio);h=w/ratio;}
      if(w<=0||h<=0)return;
      const nx=sx>0?ax:sx<0?ax-w:ax-w/2,ny=sy>0?ay:sy<0?ay-h:ay-h/2;
      s.rect=[nx,ny,nx+w,ny+h].map(v=>clamp(v,0,1));
    }
    drawFrame();
  };
  frameCanvas.onpointerup=e=>{if(framingSession?.drag?.id===e.pointerId){frameCanvas.onpointermove(e);framingSession.ratioBase=framingSession.rect.slice();framingSession.drag=null;}};
  frameCanvas.onpointercancel=()=>{const s=framingSession;if(s?.drag){s.rect=s.drag.rect;s.drag=null;drawFrame();}};
  for(const id of ["frameRatio","frameWidth","frameHeight","frameColor","frameBg"])$(id).oninput=()=>{
    const s=framingSession;if(s?.bitmap&&s.mode==="crop")fitRatio(s);drawFrame();
  };
  bind("frameCropOpen",()=>openFraming("crop"));bind("frameCanvasOpen",()=>openFraming("canvas"));
  bind("frameCancel",()=>framingDialog.close());
  framingDialog.addEventListener("keydown",e=>e.stopPropagation());
  framingDialog.addEventListener("close",()=>{if(!framingDialog.open){framingSession?.bitmap?.close();framingSession=null;}});
  bind("frameReset",()=>{
    const s=framingSession;if(!s?.bitmap)return;
    if(s.mode==="canvas"){
      if(outputFrame?.mode==="canvas")outputFrame=null;
      updateLabels();recordHistory();framingDialog.close();return;
    }
    s.rect=[0,0,1,1];s.ratioBase=s.rect.slice();$("frameRatio").value="free";drawFrame();
  });
  bind("frameApply",()=>{
    const s=framingSession;if(!s?.bitmap||s.photo!==currentPhoto())return;
    const padding=s.mode==="canvas",fixed=$("frameRatio").value==="pixels";
    if((padding||fixed)&&!frameDimensions())return;
    if(!padding){
      cropRect=rotatedRect(s.rect,-s.recipe.angle);$("cropAspect").value="frame";
      if(outputFrame?.mode==="size")outputFrame=null;
    }
    if(padding||fixed){
      const [width,height]=frameDimensions(),bg=$("frameBg").value;
      outputFrame={mode:padding?"canvas":"size",width,height,background:bg==="color"?$("frameColor").value:bg==="white"?"#ffffff":"transparent"};
      $("exportSize").value="0";syncExportUI();
      if(padding&&bg==="transparent"){$("exportFormat").value="png";syncExportUI();}
    }
    updateLabels();recordHistory();framingDialog.close();
    $("status").textContent=padding?"余白を適用しました。書き出しプレビューで確認できます":"切り抜き枠を適用しました";
  });

  const exportView = $("exportViewDialog"), proofImage = $("exportViewImage");
  let exportSession = null;
  const proofFormat = $("exportViewFormat");
  proofFormat.replaceChildren(...[...$("exportFormat").options].map(o => o.cloneNode(true)));

  function bindPreviewBackdrop(select, color, surface) {
    function update() {
      color.hidden = select.value !== "custom";
      const background = color.hidden ? select.value : color.value;
      surface.style.background = select.closest("[hidden]") || background === "checker" ? "" : background;
    }
    select.addEventListener("change", update);
    color.addEventListener("input", update);
    update();
    return update;
  }
  const updateExportBackdrop = bindPreviewBackdrop($("exportViewBackdrop"), $("exportViewBackdropColor"), proofImage);
  const copyExportButton = $("exportViewCopy");
  const copyExportStatus = $("exportViewCopyStatus");
  const handle = $("wmHandle");
  let markDrag = null;
  function proofBox(s) {
    const part = s?.output?.exportFormat==="jpeg-pair" ? $("exportViewPart").value : "view";
    return s?.boxes?.[part];
  }
  function placeHandle(s,dx=0,dy=0) {
    const box = proofBox(s);
    handle.hidden = !box || proofImage.hidden;
    if (handle.hidden) return;
    const [x,y,w,h] = box;
    handle.style.left = ((x+dx)*100/proofImage.naturalWidth)+"%";
    handle.style.top = ((y+dy)*100/proofImage.naturalHeight)+"%";
    handle.style.width = (w*100/proofImage.naturalWidth)+"%";
    handle.style.height = (h*100/proofImage.naturalHeight)+"%";
  }
  function movedMark(s,dx,dy) {
    const mark=s.recipe.exportWatermark, box=proofBox(s);
    return {...mark,x:clamp(mark.x+(box[4]?dx/box[4]:0),0,1),y:clamp(mark.y+(box[5]?dy/box[5]:0),0,1)};
  }
  handle.onpointerdown=e=>{
    if (e.button!==0 || !proofBox(exportSession) || markDrag) return;
    e.preventDefault();markDrag={id:e.pointerId,x:e.clientX,y:e.clientY};
    handle.setPointerCapture(e.pointerId);
  };
  function pointerMark(e){
    const scale=proofImage.naturalWidth/proofImage.getBoundingClientRect().width;
    return movedMark(exportSession,(e.clientX-markDrag.x)*scale,(e.clientY-markDrag.y)*scale);
  }
  handle.onpointermove=e=>{
    if (markDrag?.id!==e.pointerId) return;
    const s=exportSession,next=pointerMark(e),prev=s.recipe.exportWatermark,box=proofBox(s);
    placeHandle(s,(next.x-prev.x)*box[4],(next.y-prev.y)*box[5]);
  };
  handle.onpointerup=e=>{
    if (markDrag?.id!==e.pointerId) return;
    const s=exportSession, mark=pointerMark(e), old=s.recipe.exportWatermark;
    markDrag=null;
    if (mark.x===old.x && mark.y===old.y) return;
    s.recipe.exportWatermark=mark;renderExportView();
  };
  handle.onlostpointercapture=()=>{if(markDrag){markDrag=null;placeHandle(exportSession);}};
  handle.onkeydown=e=>{
    const dir={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
    const s=exportSession;
    if (!dir || !proofBox(s)) return;
    e.preventDefault();const step=e.shiftKey?10:1;
    s.recipe.exportWatermark=movedMark(s,dir[0]*step,dir[1]*step);
    renderExportView().then(()=>{if(s===exportSession && !handle.hidden)handle.focus({preventScroll:true});});
  };

  function sizeExportView() {
    if (proofImage.hidden) return;
    const viewport = $("exportViewScroll");
    const scale = $("exportViewZoom").value === "actual" ? 1/devicePixelRatio :
      Math.min(viewport.clientWidth/proofImage.naturalWidth,viewport.clientHeight/proofImage.naturalHeight);
    proofImage.style.width = proofImage.naturalWidth*scale+"px";
  }
  new ResizeObserver(sizeExportView).observe($("exportViewScroll"));
  function enableProofActions(enabled) {
    for (const id of ["exportViewSave","exportViewReturn","exportViewCompare"]) $(id).disabled = !enabled;
    copyExportButton.disabled = !enabled || copyExportButton.hidden;
    copyExportStatus.textContent = "";
  }
  function clearExportView(s) {
    ++s.version;
    s.file = null; s.views = null; s.boxes = null; markDrag=null; handle.hidden=true;
    const pair = proofFormat.value === "jpeg-pair", jpeg = pair || proofFormat.value === "jpeg";
    const png = proofFormat.value === "png";
    $("exportViewRadiusRow").hidden = $("exportViewBackdropRow").hidden = copyExportButton.hidden = !png;
    updateExportBackdrop();
    $("exportViewBudgetRow").hidden = !jpeg;
    $("exportViewThumbRow").hidden = $("exportViewPartRow").hidden = !pair;
    $("exportViewPart").disabled = true;
    $("exportViewSizeLabel").textContent = pair ? "詳細用の長辺（px、0は原寸）" : "長辺（px、0は原寸）";
    proofImage.hidden = true; proofImage.removeAttribute("src");
    if (s.url) URL.revokeObjectURL(s.url);
    s.url = null; s.displayedPart = null; enableProofActions(false);
    $("exportViewPrevious").checked = false; $("exportViewPreviousRow").hidden = true;
    $("exportViewQuality").disabled = !jpeg;
  }
  async function showExportPart(s) {
    if (!s?.views || s !== exportSession) return;
    const pair = s.output.exportFormat === "jpeg-pair";
    const part = pair ? $("exportViewPart").value : "view";
    const saved = matchingProof(s.photo, s.recipe);
    const comparable = saved && saved.output.exportFormat === s.output.exportFormat && saved.part === part;
    $("exportViewPreviousRow").hidden = !comparable;
    if (!comparable) $("exportViewPrevious").checked = false;
    const previous = $("exportViewPrevious").checked;
    const view = previous ? saved.blob : s.views[part], url = URL.createObjectURL(view);
    if (s.url) URL.revokeObjectURL(s.url);
    s.url = url;
    s.displayedPart = null; enableProofActions(false);
    proofImage.hidden = true; handle.hidden = true;
    proofImage.src = url;
    try {
      await proofImage.decode();
    } catch (error) {
      if (s === exportSession && s.url === url) throw error;
      return;
    }
    if (s !== exportSession || s.url !== url) return;
    proofImage.hidden = false; sizeExportView();
    if (previous) {
      $("exportViewStatus").textContent = saved.label;
      return;
    }
    s.displayedPart = part; placeHandle(s); enableProofActions(true);
    const bytes = pair ? view.size : s.file.size;
    $("exportViewStatus").textContent = proofImage.naturalWidth+" × "+proofImage.naturalHeight+" px　"+
      (bytes/1000).toLocaleString("ja-JP",{maximumFractionDigits:3})+" KB"+
      (s.output.exportFormat==="tiff16" ? "　16bit TIFFを8bitで表示" : "")+
      (proofBox(s) ? "　透かしの枠をドラッグして移動" : "");
  }
  for (const id of ["exportViewPart","exportViewPrevious"]) bind(id,async () => {
    try { await showExportPart(exportSession); }
    catch (error) { $("exportViewStatus").textContent = friendly(error); }
  }, "change");
  async function renderExportView() {
    const s = exportSession;
    if (!s) return;
    clearExportView(s);
    const version = s.version;
    const size = $("exportViewSize").valueAsNumber, quality = $("exportViewQuality").valueAsNumber;
    const pair = proofFormat.value==="jpeg-pair", jpeg = pair || proofFormat.value==="jpeg";
    const maxKB = Number($("exportViewMaxKB").value), thumbSize = Number($("exportViewThumbSize").value);
    const cornerRadius = Number($("exportViewCornerRadius").value);
    if (proofFormat.value === "png" && (!$("exportViewCornerRadius").validity.valid || cornerRadius < 0)) {
      $("exportViewStatus").textContent = "角Rを0以上のピクセル数で指定してください。";
      return;
    }
    if (jpeg && (!Number.isInteger(maxKB) || maxKB<0 || maxKB>1000000)) {
      $("exportViewStatus").textContent = "容量上限は0～1000000 KBの整数で指定してください。";
      return;
    }
    if (pair && (!Number.isInteger(thumbSize) || thumbSize<16 || thumbSize>20000 || (size && thumbSize>=size))) {
      $("exportViewStatus").textContent = "一覧用の長辺は16～20000pxで、詳細用より小さく指定してください。";
      return;
    }
    if (!Number.isInteger(size) || (size!==0 && size<16) || size>20000 ||
        (jpeg && (!Number.isInteger(quality) || quality<60 || quality>100))) {
      $("exportViewStatus").textContent = "長辺は0または16～20000、JPEG品質は60～100で指定してください。";
      return;
    }
    const output = {exportFormat:proofFormat.value, exportCornerRadius:Math.max(0,cornerRadius), exportMaxKB:maxKB, exportThumbSize:thumbSize, exportSize:size, quality:Number.isFinite(quality) ? quality : s.recipe.quality,
                    exportSharpen:$("exportViewSharpen").checked};
    $("exportViewStatus").textContent = "書き出し結果を作成しています…";
    $("exportViewGenerate").disabled = true;
    try {
      const response = await post("export-proof",{...s.recipe,...output,token:s.photo.token,transient:true});
      let file, views;
      if (pair || output.exportFormat === "psd" || output.exportFormat.startsWith("tiff")) {
        const parts = await response.formData();
        file = parts.get("file");
        views = pair ? {detail:parts.get("detail"),thumb:parts.get("thumb")} : {view:parts.get("view")};
      } else {
        file = await response.blob(); views = {view:file};
      }
      if (exportSession!==s || version!==s.version) return;
      s.boxes = JSON.parse(response.headers.get("X-Watermark-Boxes")||"{}");
      s.file = file; s.views = views; s.output = output;
      $("exportViewPart").disabled = !pair;
      await showExportPart(s);
    } catch (error) {
      if (exportSession===s && version===s.version) $("exportViewStatus").textContent = friendly(error);
    } finally {
      if (exportSession===s && version===s.version) $("exportViewGenerate").disabled = false;
    }
  }
  function openExportView(ref=null) {
    const photo = currentPhoto();
    if (photo.offline) throw Error("元写真のドライブを接続してください");
    if (exportSession) clearExportView(exportSession);
    const recipe = {...settings(), ...ref?.output};
    exportSession = {photo,recipe,version:0};
    $("exportViewOptions").open = !matchMedia("(max-width:600px)").matches;
    proofFormat.value = recipe.exportFormat; $("exportViewSize").value = recipe.exportSize;
    $("exportViewCornerRadius").value = recipe.exportCornerRadius||0;
    $("exportViewMaxKB").value = recipe.exportMaxKB||"";
    $("exportViewThumbSize").value = recipe.exportThumbSize??320;
    $("exportViewPart").value = ref?.part === "thumb" ? "thumb" : "detail";
    $("exportViewQuality").value = recipe.quality; $("exportViewSharpen").checked = recipe.exportSharpen;
    $("exportViewZoom").value = "actual"; exportView.showModal(); return renderExportView();
  }
  bind("exportViewOpen", () => openExportView());
  for (const id of ["exportViewFormat","exportViewSize","exportViewSharpen","exportViewQuality","exportViewMaxKB","exportViewThumbSize","exportViewCornerRadius"])
    $(id).addEventListener("input", () => {
      if (!exportSession) return;
      if (id==="exportViewFormat" && proofFormat.value==="jpeg-pair" && Number($("exportViewSize").value)===0)
        $("exportViewSize").value = 1600;
      clearExportView(exportSession);
      $("exportViewGenerate").disabled = false;
      $("exportViewStatus").textContent = "設定を変更しました。更新すると仕上がりを確認できます。";
    });
  bind("exportViewGenerate",renderExportView);
  bind("exportViewZoom",sizeExportView,"change");
  function keepProofSettings(s){
    if (photos[photoIndex]===s.photo) {
      applyExportPreset({format:s.output.exportFormat,outputFrame:s.recipe.outputFrame,watermark:s.recipe.exportWatermark,cornerRadius:s.output.exportCornerRadius,size:s.output.exportSize,maxKB:s.output.exportMaxKB,thumbSize:s.output.exportThumbSize,quality:s.output.quality,sharpen:s.output.exportSharpen});
      recordHistory();
    }
  }
  bind("exportViewCompare", () => {
    const s = exportSession;
    if (!s?.displayedPart || s.photo !== currentPhoto()) return;
    const part = s.displayedPart;
    const format = proofFormat.selectedOptions[0].textContent;
    const suffix = part === "view" ? "" : " " + $("exportViewPart").selectedOptions[0].textContent;
    const label = "固定した書き出し　" + format + suffix + " " + proofImage.naturalWidth + "×" + proofImage.naturalHeight;
    const ref = {blob:s.views[part], part, region:s.boxes?.["content-"+part], label:s.output.exportFormat === "tiff16" ? label + "（8bit表示）" : label, framing:JSON.stringify(framing(s.recipe)),
                 output:{...s.output, outputFrame:s.recipe.outputFrame, exportWatermark:s.recipe.exportWatermark}};
    proofReferences.set(s.photo, ref);
    keepProofSettings(s); exportView.close(); setPanelMode("raw", true);
    openArea(false, ref);
  });
  bind("exportViewReturn",()=>{
    const s=exportSession;if(!s?.file)return;
    keepProofSettings(s);exportView.close();setPanelMode("raw",true);
    $("panelRaw").scrollIntoView({block:"start"});$("panelRaw").focus({preventScroll:true});
  });
  bind("exportViewCopy",async () => {
    const s = exportSession;
    if (copyExportButton.disabled || !s?.displayedPart || s.output.exportFormat !== "png") return;
    const url = s.url;
    const showingSamePng = () => exportView.open && s === exportSession && s.url === url;
    copyExportButton.disabled = true;
    try {
      await copyPng(() => s.file);
      if (showingSamePng()) copyExportStatus.textContent = "PNGをコピーしました";
    } catch (error) {
      if (showingSamePng()) copyExportStatus.textContent = friendly(error);
    } finally {
      if (showingSamePng()) copyExportButton.disabled = false;
    }
  });
  bind("exportViewSave",() => {
    const s = exportSession;
    if (!s?.file || $("exportViewSave").disabled) return;
    const url = URL.createObjectURL(s.file), a = document.createElement("a");
    a.download = (s.photo.name.replace(/\.[^.]+$/,"")||"picture")+"_developed."+extFor(s.output.exportFormat);
    a.href = url; a.click(); setTimeout(()=>URL.revokeObjectURL(url),5000);
    keepProofSettings(s);
    exportView.close(); $("status").textContent = a.download+" を保存しました";
  });
  bind("exportViewClose",()=>exportView.close());
  exportView.addEventListener("keydown",e=>e.stopPropagation());
  exportView.addEventListener("close",() => {
    if (exportView.open || !exportSession) return;
    clearExportView(exportSession); exportSession=null;
  });

  bind("newSubjectAdjustment",async()=>{
    const button=$("newSubjectAdjustment"),photo=token;
    if(!photo||readyPhotoToken!==photo)throw Error("写真を開いてください");
    if(adjustmentLayers.length>=64)throw Error("調整レイヤーの上限です");
    const row=readAdjustment({type:"exposure",target:"",name:"被写体の露光量"});
    const recipe=settings(),original=JSON.stringify(recipe);
    setBusy(button,"被写体を検出中…");
    try{
      row.mask=await (await post("subject-mask",{...recipe,token:photo,adjustmentLayers:[...recipe.adjustmentLayers,row],
                                             adjustmentIndex:recipe.adjustmentLayers.length})).json();
      if(token!==photo||JSON.stringify(settings())!==original)throw Error("編集中の写真が変わりました。もう一度選択してください");
      adjustmentLayers.push(row);adjustmentIndex=adjustmentLayers.length-1;stackSelection=row;
      $("adjustTools").closest("details").open=$("adjustMaskTools").open=true;adjustmentChanged();
      $("adjEVNumber").focus();$("status").textContent="被写体の露光量を調整できます。マスクを反転すると背景に効きます。";
    }finally{clearBusy(button);button.disabled=false;}
  });
  bind("subjectMask",async()=>{
    const row=adjustmentLayers[adjustmentIndex],photo=token,version=++maskRequest;
    if(!row||!photo)return;
    const old=JSON.stringify(row.mask),scope=adjustmentScope(row),button=$("subjectMask");
    setBusy(button,"被写体を検出中…");
    try{
      const mask=await adjustmentPost("subject-mask",{});
      if(token!==photo||version!==maskRequest||!adjustmentLayers.includes(row)||
          adjustmentScope(row)!==scope||JSON.stringify(row.mask)!==old)return;
      row.mask=mask;adjustmentChanged();$("status").textContent="被写体を選択しました。反転すると背景を調整できます。";
    }finally{clearBusy(button);button.disabled=false;}
  });

  const maskDialog=$("maskBrushDialog"), brushCanvas=$("maskBrushCanvas");
  let brushSession=null;
  function drawOnePixelStroke(ctx, stroke, size) {
    // A hard 1px dab or line covers whole source pixels, including both ends.
    const pixel = ([x,y]) => [Math.round(x*(size.width-1)), Math.round(y*(size.height-1))];
    let [x,y] = pixel(stroke.points[0]);
    ctx.save();
    ctx.globalCompositeOperation = stroke.erase ? "destination-out" : "source-over";
    ctx.fillStyle = "#fff";
    ctx.fillRect(x,y,1,1);
    for (let i=1; i<stroke.points.length; i++) {
      const [tx,ty] = pixel(stroke.points[i]);
      const dx=Math.abs(tx-x), dy=Math.abs(ty-y), sx=Math.sign(tx-x), sy=Math.sign(ty-y);
      let error=dx-dy;
      while (x!==tx || y!==ty) {
        const twice=2*error;
        if (twice>=-dy) { error-=dy; x+=sx; }
        if (twice<=dx) { error+=dx; y+=sy; }
        ctx.fillRect(x,y,1,1);
      }
    }
    ctx.restore();
  }
  function drawMaskEditor(s){
    const {width:w,height:h}=brushCanvas;
    const detail=s.detail;
    const ctx=brushCanvas.getContext("2d");
    ctx.clearRect(0,0,w,h);ctx.drawImage(detail?.image || s.photoView,0,0,w,h);
    const layer=s.overlay.getContext("2d");
    layer.clearRect(0,0,w,h);layer.drawImage(detail?.initial || s.initial,0,0);
    layer.save();
    if (detail) layer.translate(-detail.x,-detail.y);
    const width=detail ? s.fullSize.width : w, height=detail ? s.fullSize.height : h;
    for (const stroke of s.strokes) {
      if (stroke.diameterPx===1 && stroke.hardness===1) {
        layer.save();
        if (!detail) layer.scale(w/s.fullSize.width,h/s.fullSize.height);
        drawOnePixelStroke(layer,stroke,s.fullSize);
        layer.restore();
      } else {
        drawClientLayerStroke(layer,stroke,width,height,true);
      }
    }
    layer.restore();
    layer.save();layer.globalCompositeOperation="source-in";layer.fillStyle="#ff4138";layer.fillRect(0,0,w,h);layer.restore();
    ctx.globalAlpha=.45;ctx.drawImage(s.overlay,0,0);ctx.globalAlpha=1;
    $("maskBrushUndo").disabled=!s.strokes.length || s.saving;
    $("maskBrushRedo").disabled=!s.redo.length || s.saving;
    const original = s.cutout?.strokes;
    const changed = original ? s.strokes.length !== original.length || s.strokes.at(-1) !== original.at(-1) : s.strokes.length > 0;
    $("maskBrushApply").disabled=!changed || s.saving;
    $("maskBrushRecord").disabled=!s.applyResult || s.saving;
  }
  function brushMaskCanvas(mask,w,h,invert) {
    const canvas=document.createElement("canvas");canvas.width=w;canvas.height=h;
    const ctx=canvas.getContext("2d");ctx.drawImage(mask,0,0,w,h);mask.close();
    const pixels=ctx.getImageData(0,0,w,h);
    for(let i=0;i<pixels.data.length;i+=4)pixels.data[i+3]=invert?255-pixels.data[i]:pixels.data[i];
    ctx.putImageData(pixels,0,0);
    return canvas;
  }
  function setBrushView(s,detail=null) {
    s.detail?.image.close();s.detail=detail;
    const initial=detail?.initial || s.initial;
    brushCanvas.width=initial.width;brushCanvas.height=initial.height;
    s.overlay=initial.cloneNode();
    brushCanvas.style.width=detail ? initial.width*detail.zoom/devicePixelRatio+"px" : "";
    brushCanvas.style.maxWidth=brushCanvas.style.maxHeight=detail ? "none" : "";
    brushCanvas.style.imageRendering=detail ? "pixelated" : "";
    $("cutoutBrushPick").hidden=!detail;
    $("cutoutBrushPixelsRow").hidden=!detail;
    $("brushPercentRow").hidden=!!detail;
    brushCanvas.hidden=false;drawMaskEditor(s);
  }
  function releaseBrush(s) {
    s?.photoView?.close();s?.detail?.image.close();
  }
  async function openMaskBrush(s, loadImages) {
    releaseBrush(brushSession);
    brushSession=s;brushCanvas.hidden=true;s.viewVersion=0;s.redo=s.cutout?.redo.slice() || [];
    $("cutoutZoomControl").hidden=!s.cutout;$("cutoutBrushZoom").value="fit";$("cutoutBrushZoom").disabled=true;
    $("cutoutBrushPick").hidden=$("cutoutBrushPixelsRow").hidden=true;$("brushPercentRow").hidden=false;
    $("maskBrushTitle").textContent=s.cutout ? "切り抜く範囲を修正" : "調整マスクを修正";
    $("maskBrushRecord").hidden=!s.applyResult;
    $("maskBrushRecord").disabled=true;$("maskBrushCancel").disabled=false;
    maskDialog.showModal();
    $("maskBrushRedo").disabled=$("maskBrushUndo").disabled=$("maskBrushApply").disabled=true;
    $("maskBrushStatus").textContent="マスクを読み込み中…";
    try{
      const [base,mask,fullSize] = await loadImages();
      if(brushSession!==s || !maskDialog.open){base.close();mask.close();return;}
      s.photoView=base;s.fullSize=fullSize;
      const scale=Math.min(1,1400/Math.max(base.width,base.height));
      s.initial=brushMaskCanvas(mask,Math.max(1,Math.round(base.width*scale)),Math.max(1,Math.round(base.height*scale)),s.row?.mask.invert);
      setBrushView(s);$("cutoutBrushZoom").disabled=!s.cutout;
      $("maskBrushStatus").textContent=s.cutout ? "赤が切り抜きに残る範囲です。" : "赤は調整がかかる範囲です。";
    }catch(error){if(brushSession===s)$("maskBrushStatus").textContent=friendly(error);}
  }
  bind("maskBrushOpen",()=>{
    const row=adjustmentLayers[adjustmentIndex];if(!row?.mask)return;
    const s={row,token,mask:JSON.stringify(row.mask),scope:adjustmentScope(row),strokes:[],points:0};
    return openMaskBrush(s, () => Promise.all([
      post("mask-reference",{...settings(),token,adjustmentIndex}).then(r=>r.blob()).then(b=>createImageBitmap(b)),
      fetch("/api/layer-asset/"+row.mask.assetId).then(r=>r.blob()).then(b=>createImageBitmap(b))
    ]));
  });
  function pickBrushArea(s) {
    ++s.viewVersion;s.loading=false;s.picking=$("cutoutBrushZoom").value!=="fit";
    setBrushView(s);
    $("maskBrushStatus").textContent=s.picking ? "拡大する位置をタップしてください。Enterで中央を表示します。" : "赤が切り抜きに残る範囲です。";
    if (s.picking) brushCanvas.focus({preventScroll:true});
  }
  async function loadBrushArea(s,cx,cy) {
    const version=++s.viewVersion, zoom=Number($("cutoutBrushZoom").value);
    const {width:fw,height:fh}=s.fullSize;
    const width=clamp(Math.floor($("brushViewport").clientWidth*devicePixelRatio/zoom),1,Math.min(fw,2048));
    const height=clamp(Math.floor(innerHeight*.49*devicePixelRatio/zoom),1,Math.min(fh,2048));
    const x=clamp(Math.round(cx*fw-width/2),0,fw-width), y=clamp(Math.round(cy*fh-height/2),0,fh-height);
    s.loading=true;s.picking=false;
    $("maskBrushStatus").textContent="原寸の画像とマスクを読み込み中…";
    try {
      const [image,mask]=await loadCutoutBrushImages(s.cutout,{x,y,width,height});
      if (brushSession!==s || s.viewVersion!==version || !maskDialog.open) { image.close();mask.close();return; }
      const initial=brushMaskCanvas(mask,width,height,false);
      setBrushView(s,{x,y,image,initial,zoom});s.loading=false;
      $("maskBrushStatus").textContent="赤が切り抜きに残る範囲です。矢印キーで表示位置を移動できます。";
      brushCanvas.focus({preventScroll:true});
    } catch(error) {
      if (brushSession!==s || s.viewVersion!==version) return;
      pickBrushArea(s);
      $("maskBrushStatus").textContent=friendly(error)+"　位置を選び直してください。";
    }
  }
  $("cutoutBrushZoom").onchange=()=>{
    const s=brushSession;if (!s?.fullSize) return;
    if (s.detail && $("cutoutBrushZoom").value!=="fit") {
      loadBrushArea(s,(s.detail.x+brushCanvas.width/2)/s.fullSize.width,(s.detail.y+brushCanvas.height/2)/s.fullSize.height);
    } else pickBrushArea(s);
  };
  $("cutoutBrushPick").onclick=()=>pickBrushArea(brushSession);
  brushCanvas.onkeydown=e=>{
    const s=brushSession;if (!s?.cutout || s.loading || s.pointer!=null) return;
    if (s.picking && e.key==="Enter") { e.preventDefault();loadBrushArea(s,.5,.5);return; }
    const dir={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
    if (!dir || !s.detail) return;
    e.preventDefault();
    loadBrushArea(s,(s.detail.x+brushCanvas.width*(.5+dir[0]/2))/s.fullSize.width,
                    (s.detail.y+brushCanvas.height*(.5+dir[1]/2))/s.fullSize.height);
  };
  function brushPoint(e){
    const box=brushCanvas.getBoundingClientRect();
    const x=clamp((e.clientX-box.left)/box.width,0,1),y=clamp((e.clientY-box.top)/box.height,0,1);
    const s=brushSession;
    if (!s.detail) return [x,y];
    return [(s.detail.x+Math.min(brushCanvas.width-1,Math.floor(x*brushCanvas.width)))/Math.max(1,s.fullSize.width-1),
            (s.detail.y+Math.min(brushCanvas.height-1,Math.floor(y*brushCanvas.height)))/Math.max(1,s.fullSize.height-1)];
  }
  brushCanvas.onpointerdown=e=>{
    const s=brushSession;if(!s?.photoView||s.saving||s.loading||s.pointer!=null||e.button!==0)return;
    if(s.picking){loadBrushArea(s,...brushPoint(e));return;}
    if(s.strokes.length>=128||s.points>=12000){$("maskBrushStatus").textContent=s.cutout ? "ブラシの上限です。一筆戻すと描き直せます。" : "いったん反映してから続きを描いてください";return;}
    const diameterPx=$("cutoutBrushPixels").valueAsNumber;
    if (s.detail && (!Number.isInteger(diameterPx) || diameterPx<1 || diameterPx>256)) {
      $("maskBrushStatus").textContent="原寸の幅を1〜256pxの整数で指定してください。";return;
    }
    const size=s.detail ? diameterPx/Math.max(s.fullSize.width,s.fullSize.height) : clamp(Number($("adjustmentBrushSize").value)||3,.2,30)/100;
    const hardness=clamp($("adjustmentBrushHardness").valueAsNumber,0,100)/100;
    s.redo.length=0;
    s.strokes.push({erase:$("maskBrushMode").value==="erase",...(s.detail?{diameterPx}:{}),size,opacity:1,hardness:Number.isFinite(hardness)?hardness:1,points:[brushPoint(e)]});
    s.pointer=e.pointerId;s.points++;brushCanvas.setPointerCapture(e.pointerId);drawMaskEditor(s);
  };
  brushCanvas.onpointermove=e=>{
    const s=brushSession;if(!s||s.pointer!==e.pointerId||s.points>=12000)return;
    const stroke=s.strokes.at(-1);if(stroke.points.length>=1024)return;
    stroke.points.push(brushPoint(e));s.points++;drawMaskEditor(s);
  };
  brushCanvas.onlostpointercapture=()=>{if(brushSession)brushSession.pointer=null;};
  function stepBrush(redo) {
    const s=brushSession;if (!s?.photoView || s.saving || s.pointer!=null) return;
    const from=redo ? s.redo : s.strokes, to=redo ? s.strokes : s.redo;
    const stroke=from.pop();if (!stroke) return;
    to.push(stroke);s.points+=(redo ? 1 : -1)*stroke.points.length;drawMaskEditor(s);
  }
  bind("maskBrushUndo",()=>stepBrush(false));
  bind("maskBrushRedo",()=>stepBrush(true));
  async function applyMaskBrush(event) {
    const s=brushSession;
    if(!s?.photoView || event.currentTarget.disabled || s.saving)return;
    if (s.applyResult) {
      s.recording=event.currentTarget===$("maskBrushRecord");
      s.saving=true;drawMaskEditor(s);
      $("maskBrushCancel").disabled=s.recording;
      $("maskBrushStatus").textContent=s.recording ? "この写真に切り抜きを記録しています…" : "修正した切り抜きを作成しています…";
      try { s.pending=s.applyResult(s.recording);await s.pending; }
      catch(error) { if (brushSession===s) $("maskBrushStatus").textContent=friendly(error); }
      finally {
        if (brushSession===s) {
          s.recording=s.saving=false;$("maskBrushCancel").disabled=false;drawMaskEditor(s);
        }
      }
      return;
    }
    if (s.cutout) {
      if (s.cutout !== cutoutSession || s.cutout.revision !== s.revision) return;
      s.cutout.strokes = s.strokes;s.cutout.redo=s.redo;
      maskDialog.close();
      await updateCutout();
      return;
    }
    s.saving=true;drawMaskEditor(s);
    try{
      const mask=await adjustmentPost("mask-paint",{adjustmentIndex:adjustmentLayers.indexOf(s.row),strokes:s.strokes});
      if(brushSession!==s)return;
      if(s.token!==token||!adjustmentLayers.includes(s.row)||JSON.stringify(s.row.mask)!==s.mask||adjustmentScope(s.row)!==s.scope)
        throw Error("調整が変更されました。マスクを開き直してください");
      s.row.mask=mask;adjustmentChanged();maskDialog.close();
    }catch(error){if(brushSession===s)$("maskBrushStatus").textContent=friendly(error);}
    finally{if(brushSession===s){s.saving=false;drawMaskEditor(s);}}
  }
  bind("maskBrushApply",applyMaskBrush);
  bind("maskBrushRecord",applyMaskBrush);
  bind("maskBrushCancel",()=>maskDialog.close());
  maskDialog.addEventListener("cancel",e=>{if(brushSession?.recording)e.preventDefault();});
  maskDialog.addEventListener("close",()=>{
    if (!maskDialog.open) { releaseBrush(brushSession); brushSession=null; }
  });
  maskDialog.addEventListener("keydown",e=>{
    e.stopPropagation();
    if (!(e.metaKey||e.ctrlKey) || e.altKey || e.target.matches("input,textarea")) return;
    const key=e.key.toLowerCase();
    if (key==="z" || key==="y") {e.preventDefault();stepBrush(key==="y"||e.shiftKey);}
  });

  let variants={}, variantPhoto=null;
  function variantOptions(preferred) {
    const names=Object.keys(variants);
    for(const id of ["variantLeft","variantRight"]){
      const sel=$(id), previous=sel.value;
      sel.replaceChildren(new Option("現在の編集",""));
      for(const name of names)sel.add(new Option(name,name));
      sel.value=id==="variantRight" && preferred ? preferred : previous;
      if(sel.selectedIndex<0)sel.selectedIndex=0;
    }
    $("variantsCompare").disabled=!names.length;
    $("variantLoad").disabled=!$("variantRight").value;
  }
  bind("variantsOpen",async()=>{
    variantPhoto=currentPhoto(); const data=await catalog("variants",{token:variantPhoto.token});
    if(variantPhoto!==photos[photoIndex])return;
    variants=data.variants; variantOptions(Object.keys(variants).at(-1)); $("variantStatus").textContent="";
    $("variantsDialog").showModal();
  });
  bind("variantForm",async()=>{
    const name=$("variantName").value.trim();
    const data=await catalog("variants",{token:variantPhoto.token,name,recipe:settings()});
    variants=data.variants;variantOptions(name);$("variantName").value="";$("variantStatus").textContent=name+"を保存しました";
  },"submit");
  $("variantRight").onchange=()=>$("variantLoad").disabled=!$("variantRight").value;
  bind("variantsCompare",()=>{
    const names=[$("variantLeft").value,$("variantRight").value];
    if(names[0]===names[1])throw Error("異なる2案を選んでください");
    startComparison("variants",names.map(n=>({data:variantPhoto,snapshot:n?variants[n]:settings(),label:n||"現在の編集"})),"現像別案の比較");
  });
  bind("variantLoad",()=>{
    const v=variants[$("variantRight").value];if(!v)return;
    recordHistory();applyRecipe({...settings(),...v});recordHistory();$("variantsDialog").close();
  });
  bind("variantsClose",()=>$("variantsDialog").close());

  const cutoutDialog = $("cutoutDialog"), cutoutImage = $("cutoutPreview");
  let cutoutSession = null;
  function cutoutDisplay() {
    if (cutoutImage.hidden || !cutoutImage.naturalWidth) return;
    const scroll=$("cutoutScroll");
    const scale=$("cutoutZoom").value==="actual" ? 1/devicePixelRatio :
      Math.min(1,scroll.clientWidth/cutoutImage.naturalWidth,scroll.clientHeight/cutoutImage.naturalHeight);
    cutoutImage.style.maxWidth=cutoutImage.style.maxHeight="none";
    cutoutImage.style.width=cutoutImage.naturalWidth*scale+"px";
  }
  new ResizeObserver(cutoutDisplay).observe($("cutoutScroll"));
  const cutoutFrame=$("cutoutFrame"), cutoutOriginal=$("cutoutOriginal");
  function showCutoutComparison() {
    const visible=!!cutoutSession?.originalUrl && !cutoutImage.hidden && $("cutoutCompare").checked;
    const split=$("cutoutSplit").valueAsNumber;
    $("cutoutDivider").hidden=$("cutoutSplitRow").hidden=cutoutOriginal.hidden=!visible;
    cutoutFrame.classList.toggle("comparing",visible);
    cutoutOriginal.style.clipPath="inset(0 "+(100-split)+"% 0 0)";
    $("cutoutDivider").style.left=split+"%";
  }
  $("cutoutSplit").oninput=showCutoutComparison;
  function dragComparison(e) {
    const box=cutoutFrame.getBoundingClientRect();
    $("cutoutSplit").value=clamp(100*(e.clientX-box.left)/box.width,0,100);showCutoutComparison();
  }
  cutoutFrame.onpointerdown=e=>{
    if (!cutoutOriginal.hidden && e.isPrimary && e.button===0) {
      e.preventDefault();cutoutFrame.setPointerCapture(e.pointerId);dragComparison(e);
    }
  };
  cutoutFrame.onpointermove=e=>{if (cutoutFrame.hasPointerCapture(e.pointerId)) dragComparison(e);};
  $("cutoutCompare").onchange=()=>{
    if ($("cutoutCompare").checked && !cutoutSession?.originalUrl) updateCutout();
    else showCutoutComparison();
  };
  function clearCutoutImages(s) {
    for (const url of [s.url,s.originalUrl]) if (url) URL.revokeObjectURL(url);
    s.url=s.originalUrl=null;s.blob=null;
    cutoutImage.hidden=true;cutoutImage.removeAttribute("src");cutoutOriginal.removeAttribute("src");showCutoutComparison();
  }
  const cutoutOutputForm=$("cutoutOutputForm");
  const cutoutPresetKey="picturekitCutoutOutput";
  function syncCutoutOutputFields() {
    const mode=$("cutoutOutputMode").value, fixed=mode==="fixed";
    $("cutoutOutputSize").hidden=!fixed;
    $("cutoutOutputWidth").disabled=$("cutoutOutputHeight").disabled=!fixed;
    $("cutoutPaddingRow").hidden=$("cutoutPadding").disabled=mode==="source";
    $("cutoutPaddingLabel").textContent=fixed ? "最小余白（px）" : "追加の余白（px）";
    $("cutoutOutputColor").hidden=$("cutoutOutputBg").value!=="custom";
  }
  function setCutoutOutput(value) {
    const v=value || {};
    $("cutoutOutputMode").value=v.mode || "tight";
    $("cutoutPadding").value=v.padding ?? 0;
    $("cutoutOutputWidth").value=v.width ?? 400;$("cutoutOutputHeight").value=v.height ?? 400;
    const bg=typeof v.background==="string" ? v.background : "transparent";
    $("cutoutOutputBg").value=bg==="transparent" ? bg : bg.toLowerCase()==="#ffffff" ? "white" : "custom";
    $("cutoutOutputColor").value=bg.startsWith("#") ? bg : "#192e49";
    syncCutoutOutputFields();
  }
  function readCutoutOutput() {
    const mode=$("cutoutOutputMode").value;
    const bg=$("cutoutOutputBg").value;
    const background=bg==="custom" ? $("cutoutOutputColor").value : bg==="white" ? "#ffffff" : "transparent";
    const output={mode,background};
    if (mode!=="source") {
      const padding=$("cutoutPadding").valueAsNumber;
      if (!Number.isInteger(padding) || padding<0 || padding>=10000) throw Error("余白を0〜9999pxの整数で指定してください");
      output.padding=padding;
    }
    if (mode==="fixed") {
      const width=$("cutoutOutputWidth").valueAsNumber, height=$("cutoutOutputHeight").valueAsNumber;
      if (![width,height].every(n=>Number.isInteger(n)&&n>=1&&n<=20000) || width*height>90000000)
        throw Error("幅と高さは各辺1〜20000px、合計9000万画素以内で指定してください");
      if (2*output.padding>=Math.min(width,height)) throw Error("余白を指定サイズの短辺の半分より小さくしてください");
      Object.assign(output,{width,height});
    }
    return mode==="tight" && background==="transparent" && !output.padding ? null : output;
  }
  // PNGs are already compressed. Keep the original blobs and checksum them a chunk at a time.
  const zipCrcTable=Uint32Array.from({length:256},(_,value)=>{
    for (let bit=0;bit<8;bit++) value=(value>>>1)^((value&1) ? 0xedb88320 : 0);
    return value;
  });
  class CutoutZip {
    parts=[];
    directory=[];
    names=new Set();
    offset=0;
    directorySize=0;

    async add(photoName, blob, signal) {
      const stem=photoName.replace(/\.[^.]+$/,"").normalize("NFC").replace(/[<>:"/\\|?*\x00-\x1f]/g,"_") || "picture";
      let name=stem+"_cutout.png", suffix=2;
      while (this.names.has(name.toLowerCase())) name=stem+"_cutout-"+suffix++ +".png";
      const filename=new TextEncoder().encode(name);
      const nextOffset=this.offset+30+filename.length+blob.size;
      const nextDirectorySize=this.directorySize+46+filename.length;
      if (nextOffset+nextDirectorySize+22>=0xffffffff || this.names.size>=65534)
        throw Error("ZIPの上限に達しました。写真を絞り込んで保存してください");

      let crc=0xffffffff;
      for (let start=0;start<blob.size;start+=1024*1024) {
        const chunk=new Uint8Array(await blob.slice(start,start+1024*1024).arrayBuffer());
        signal.throwIfAborted();
        for (const byte of chunk) crc=(crc>>>8)^zipCrcTable[(crc^byte)&255];
      }
      // ZIP32 local header. The central directory repeats its metadata starting at byte 6.
      const now=new Date(), local=new DataView(new ArrayBuffer(30));
      local.setUint32(0,0x04034b50,true);
      local.setUint16(4,20,true);
      local.setUint16(6,0x0800,true); // UTF-8 names
      local.setUint16(10,(now.getHours()<<11)|(now.getMinutes()<<5)|(now.getSeconds()>>1),true);
      local.setUint16(12,((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate(),true);
      local.setUint32(14,~crc,true);
      local.setUint32(18,blob.size,true);
      local.setUint32(22,blob.size,true);
      local.setUint16(26,filename.length,true);
      const central=new DataView(new ArrayBuffer(46));
      central.setUint32(0,0x02014b50,true);
      central.setUint16(4,20,true);
      new Uint8Array(central.buffer,6,26).set(new Uint8Array(local.buffer,4,26));
      central.setUint32(42,this.offset,true);
      this.parts.push(local.buffer,filename,blob);
      this.directory.push(central.buffer,filename);
      this.names.add(name.toLowerCase());
      this.offset=nextOffset;
      this.directorySize=nextDirectorySize;
    }

    blob() {
      const end=new DataView(new ArrayBuffer(22));
      end.setUint32(0,0x06054b50,true);
      end.setUint16(8,this.names.size,true);
      end.setUint16(10,this.names.size,true);
      end.setUint32(12,this.directorySize,true);
      end.setUint32(16,this.offset,true);
      return new Blob([...this.parts,...this.directory,end.buffer],{type:"application/zip"});
    }
  }

  function syncCutoutBatchButton(state) {
    const count=photos.filter(photoVisible).length;
    $("cutoutBatchSave").textContent="絞り込み中の"+count+"枚をZIP保存";
    $("cutoutReviewBatch").disabled=$("cutoutBatchSave").disabled=!state.blob || !count || !!state.batch;
    $("cutoutBatchCancel").hidden=!state.batch;
  }
  function compatibleCutout(photo, recipe) {
    const saved=readSavedCutout(recipe.savedCutout,photo);
    if (!saved) return null;
    // Unopened and legacy recipes can omit default geometry fields.
    const value=(frame,k)=>{
      if (k==="cropRect") return frame.cropAspect==="frame" ? frame[k] : null;
      return frame[k] ?? ({cropAspect:"original",lensProfile:"",lensAmount:100}[k] ?? 0);
    };
    return geometryKeys.every(k=>JSON.stringify(value(saved.framing,k))===JSON.stringify(value(recipe,k))) ? saved : null;
  }
  function cutoutTarget(spec, source=null) {
    const catalogPhoto=spec.photo;
    const photo=spec.data || (catalogPhoto && photos.find(p=>!p.project && p.catalogId===catalogPhoto.id && p.fingerprint===catalogPhoto.fingerprint));
    const ref=catalogPhoto ? {id:catalogPhoto.id,fingerprint:catalogPhoto.fingerprint} :
      photo.catalogId ? {id:photo.catalogId,fingerprint:photo.fingerprint} : null;
    const name=catalogPhoto ? catalogPhoto.relative.split("/").pop() : photo.name;
    const target={photo,ref,name,label:catalogPhoto?.label || name};
    if (source && source.photo===photo) {
      target.preview=source.blob;
      target.recipe=structuredClone(source.recipe);
      target.edge=structuredClone(cutoutEdge(source));
    } else if (photo) {
      const recipe=photo===photos[photoIndex] && readyPhotoToken===photo.token ? settings() : openedPhotoRecipe(photo);
      target.recipe=structuredClone(recipe);
    }
    return target;
  }

  async function withCutoutPhoto(target, output, signal, work) {
    signal.throwIfAborted();
    let photo=target.photo, owned;
    if (!photo || photo.offline) {
      if (!target.ref) throw Error("元写真のドライブを接続してください");
      // Wait for the token even on cancellation so the temporary RAW can always be released.
      owned=await catalog("open",target.ref);
      photo=owned;
    }
    try {
      signal.throwIfAborted();
      target.recipe ??= structuredClone(openedPhotoRecipe(photo));
      if (!target.edge) {
        const saved=compatibleCutout(photo,target.recipe);
        target.edge={assetId:saved?.assetId,strokes:saved?.strokes || [],shift:saved?.shift ?? 0,white:saved?.white ?? 0,output};
      }
      return await work({...target.recipe,token:photo.token},target.edge);
    } finally {
      if (owned) await post("close",{token:owned.token});
    }
  }

  function renderCutoutPng(recipe,edge,signal) {
    return post("foreground-cutout",{...recipe,cutoutEdge:edge},false,signal).then(response=>response.blob());
  }

  function downloadCutoutZip(zip) {
    const url=URL.createObjectURL(zip.blob()), link=document.createElement("a");
    link.href=url;link.download="PictureKit-cutouts.zip";link.click();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  }

  bind("cutoutBatchSave",async()=>{
    const state=cutoutSession;
    if (!state?.blob || state.batch) return;
    const output=state.output;
    const targets=photos.filter(photoVisible).map(photo=>cutoutTarget({data:photo},state));
    if (!targets.length) return;
    const controller=new AbortController(), signal=controller.signal;
    state.batch=controller;
    syncCutoutBatchButton(state);
    const status=$("cutoutBatchStatus"), errors=[], zip=new CutoutZip();
    status.hidden=false;
    try {
      for (const [i,target] of targets.entries()) {
        signal.throwIfAborted();
        status.textContent=(i+1)+" / "+targets.length+" 枚　"+target.name;
        let png=target.preview;
        if (!png) {
          try {
            png=await withCutoutPhoto(target,output,signal,(recipe,edge)=>renderCutoutPng(recipe,edge,signal));
          } catch(error) {
            signal.throwIfAborted();
            errors.push(target.name+"　"+friendly(error));
            continue;
          }
        }
        await zip.add(target.name,png,signal);
      }
      signal.throwIfAborted();
      if (zip.names.size) downloadCutoutZip(zip);
      const result=zip.names.size ? zip.names.size+"枚のPNGをZIPに保存しました" : "保存できるPNGがありませんでした";
      status.textContent=[result,...errors].join("\n");
    } catch(error) {
      if (cutoutSession===state) status.textContent=signal.aborted ? "一括保存を中止しました" : friendly(error);
    } finally {
      state.batch=null;
      if (cutoutSession===state) syncCutoutBatchButton(state);
    }
  });
  $("cutoutBatchCancel").onclick=()=>cutoutSession?.batch?.abort();

  const cutoutReview=$("cutoutReviewDialog"), reviewGrid=$("cutoutReviewGrid"), gridStatus=$("cutoutGridStatus");
  let reviewSession=null;

  async function cutoutThumbnail(png) {
    const bitmap=await createImageBitmap(png);
    try {
      const scale=Math.min(1,300/Math.max(bitmap.width,bitmap.height));
      const canvas=document.createElement("canvas");
      canvas.width=Math.max(1,Math.round(bitmap.width*scale));
      canvas.height=Math.max(1,Math.round(bitmap.height*scale));
      canvas.getContext("2d").drawImage(bitmap,0,0,canvas.width,canvas.height);
      return canvas;
    } finally { bitmap.close(); }
  }

  function showCutoutResult(entry,blob,thumb) {
    entry.blob=blob;
    entry.thumb.replaceWith(thumb);
    entry.thumb=thumb;
    entry.note.textContent="ブラシで修正";
    entry.button.disabled=false;
  }

  function reviewControls(session,busy) {
    session.busy=busy;reviewGrid.inert=busy;
    const count=session.entries.filter(entry=>entry.blob).length;
    $("cutoutReviewRetry").disabled=busy || count===session.entries.length;
    $("cutoutReviewZip").disabled=busy || !count;
    $("cutoutReviewZip").textContent=count+"枚のPNGをZIP保存";
    return count;
  }

  async function generateReview(session) {
    if (session.busy) return;
    const signal=session.controller.signal;
    reviewControls(session,true);
    try {
      let attempted=0;
      const pending=session.entries.filter(entry=>!entry.blob);
      for (const entry of pending) {
        signal.throwIfAborted();
        gridStatus.textContent=(++attempted)+" / "+pending.length+" 枚　"+entry.label;
        try {
          const png=entry.preview || await withCutoutPhoto(entry,session.output,signal,(recipe,edge)=>renderCutoutPng(recipe,edge,signal));
          const thumb=await cutoutThumbnail(png);
          signal.throwIfAborted();
          showCutoutResult(entry,png,thumb);
        } catch(error) {
          if (signal.aborted) return;
          entry.blob=null;
          entry.note.textContent=friendly(error);
        }
      }
    } finally {
      if (reviewSession===session && !signal.aborted) {
        const count=reviewControls(session,false), failed=session.entries.length-count;
        gridStatus.textContent=count+"枚を確認できます"+(failed?"　失敗 "+failed+"枚":"");
      }
    }
  }

  function rememberReviewCutout(entry,saved) {
    entry.recipe.savedCutout=saved;
    for (const photo of photos) {
      if (photo!==entry.photo && (photo.project || entry.photo?.project || photo.fingerprint!==saved.fingerprint)) continue;
      photo.savedCutout=saved;
      photo.recipe={...(photo.recipe || defaultRecipeFor(photo)),savedCutout:saved};
      if (photo===photos[photoIndex] && readyPhotoToken===photo.token) recordHistory(false);
    }
    const parent=cutoutSession;
    if (parent && parent.photo===entry.photo) {
      parent.recipe.savedCutout=saved;parent.assetId=saved.assetId;
      parent.strokes=saved.strokes.slice();parent.redo=[];
      $("cutoutFresh").hidden=false;
      updateCutout();
    }
  }

  async function editReviewEntry(session,entry) {
    if (session.busy || !entry.blob) return;
    const signal=session.controller.signal;
    reviewControls(session,true);
    gridStatus.textContent=entry.label+" のブラシを開いています…";
    try {
      await withCutoutPhoto(entry,session.output,signal,async(recipe,edge)=>{
        const cutout={recipe,strokes:edge.strokes || [],assetId:edge.assetId,shift:edge.shift,redo:entry.redo || []};
        const strokes=cutout.strokes.slice();
        const brush={cutout,strokes,points:strokes.reduce((n,stroke)=>n+stroke.points.length,0)};
        brush.applyResult=async(record)=>{
          const adjusted={...edge,strokes:brush.strokes};
          let png, saved;
          if (record) {
            if (recipeSaveTimer) stashCurrent();
            await recipeWrites;
            const parts=await (await post("cutout-review",{...recipe,cutoutEdge:adjusted,recordCutout:true})).formData();
            saved=JSON.parse(await parts.get("savedCutout").text());
            rememberReviewCutout(entry,saved);
            adjusted.assetId=saved.assetId;
            png=parts.get("result");
          } else {
            png=await renderCutoutPng(recipe,adjusted,signal);
          }
          const thumb=await cutoutThumbnail(png);
          if (signal.aborted || brushSession!==brush || !maskDialog.open) return;
          showCutoutResult(entry,png,thumb);
          entry.edge=adjusted;entry.redo=brush.redo;
          entry.note.textContent=saved ? "写真に記録済み" : "今回のPNGに反映";
          maskDialog.close();
        };
        const closed=new Promise(resolve=>maskDialog.addEventListener("close",resolve,{once:true}));
        await openMaskBrush(brush,()=>loadCutoutBrushImages(cutout));
        await closed;
        // A cancelled edit may still be rendering with this temporary photo.
        await brush.pending?.catch(()=>{});
      });
      if (!signal.aborted) gridStatus.textContent=entry.label+"　一覧に戻りました";
    } catch(error) {
      if (!signal.aborted) gridStatus.textContent=entry.label+"　"+friendly(error);
    } finally {
      if (reviewSession===session && !signal.aborted) {
        reviewControls(session,false);
        entry.button.focus({preventScroll:true});
      }
    }
  }

  function openCutoutGrid(entries,output) {
    if (!entries.length || cutoutReview.open) return;
    const session={entries,output,controller:new AbortController()};
    reviewSession=session;
    const mode=output?.mode, bg=output?.background;
    const dimensions=mode==="fixed" ? output.width+" × "+output.height+" px" : mode==="source" ? "元写真と同じ寸法・位置" : "輪郭に合わせる";
    $("cutoutReviewConditions").textContent=[dimensions,mode!=="source" && "余白 "+(output?.padding || 0)+" px",
      "PNGの背景 "+(!bg || bg==="transparent"?"透明":bg)].filter(Boolean).join("　");
    reviewGrid.replaceChildren();
    for (const entry of entries) {
      entry.button=document.createElement("button");
      entry.button.className="cutout-card";entry.button.disabled=true;
      entry.thumb=document.createElement("span");
      const caption=document.createElement("span");caption.textContent=entry.label;
      entry.note=document.createElement("small");entry.note.textContent="処理待ち";
      entry.button.append(entry.thumb,caption,entry.note);
      entry.button.onclick=()=>editReviewEntry(session,entry);
      reviewGrid.append(entry.button);
    }
    cutoutReview.showModal();reviewGrid.scrollTop=0;
    generateReview(session);
  }

  bind("cutoutReviewBatch",()=>{
    const state=cutoutSession;
    if (state?.blob && !state.batch) openCutoutGrid(photos.filter(photoVisible).map(p=>cutoutTarget({data:p},state)),state.output);
  });
  bind("catalogCutouts",()=>{
    const entries=[], included=new Set();
    for (const spec of selectedSpecs()) {
      if (!spec.photo && !spec.data) continue;
      const entry=cutoutTarget(spec), key=entry.ref ? "id:"+entry.ref.id : "token:"+entry.photo.token;
      if (!included.has(key)) { entries.push(entry);included.add(key); }
    }
    const preset=localStorage.getItem(cutoutPresetKey);
    openCutoutGrid(entries,preset ? JSON.parse(preset) : null);
  });
  $("cutoutGridBg").onchange=e=>reviewGrid.style.setProperty("--proof-bg",e.target.value);
  $("cutoutReviewRetry").onclick=()=>{if (reviewSession) generateReview(reviewSession);};
  bind("cutoutReviewZip",async()=>{
    const session=reviewSession;
    if (!session || session.busy) return;
    const signal=session.controller.signal, zip=new CutoutZip();
    reviewControls(session,true);
    try {
      for (const entry of session.entries) {
        if (!entry.blob) continue;
        gridStatus.textContent="ZIPを作成中　"+entry.label;
        await zip.add(entry.name,entry.blob,signal);
        signal.throwIfAborted();
      }
      if (zip.names.size) downloadCutoutZip(zip);
      gridStatus.textContent=zip.names.size+"枚のPNGをZIPに保存しました";
    } catch(error) { if (!signal.aborted) gridStatus.textContent=friendly(error); }
    finally { if (reviewSession===session && !signal.aborted) reviewControls(session,false); }
  });
  $("cutoutReviewClose").onclick=()=>cutoutReview.close();
  cutoutReview.addEventListener("keydown",e=>e.stopPropagation());
  cutoutReview.addEventListener("close",()=>{
    if (cutoutReview.open) return;
    reviewSession?.controller.abort();
    reviewSession=null;
    reviewGrid.replaceChildren();
  });

  function invalidateCutout(state) {
    ++state.revision;
    clearCutoutImages(state);
    syncCutoutBatchButton(state);
    $("cutoutBrushOpen").disabled=$("cutoutCopy").disabled=$("cutoutSave").disabled=$("cutoutRecord").disabled=true;
  }
  cutoutOutputForm.oninput=()=>{
    if (!cutoutSession) return;
    syncCutoutOutputFields();invalidateCutout(cutoutSession);
    $("cutoutRecordStatus").textContent="";
    $("cutoutMessage").textContent="プレビューを更新して仕上がりを確認してください";
  };
  bind("cutoutOutputForm",updateCutout,"submit");
  bind("cutoutOutputPresetSave",()=>{
    try {
      localStorage.setItem(cutoutPresetKey,JSON.stringify(readCutoutOutput()));
      $("cutoutOutputPresetLoad").disabled=false;
      $("cutoutMessage").textContent="このブラウザーに出力条件を保存しました";
    } catch(error) { $("cutoutMessage").textContent=friendly(error); }
  });
  bind("cutoutOutputPresetLoad",()=>{
    try {
      setCutoutOutput(JSON.parse(localStorage.getItem(cutoutPresetKey)));return updateCutout();
    } catch(error) { $("cutoutMessage").textContent=friendly(error); }
  });
  function cutoutEdge(state) {
    const edge={shift:Number($("cutoutShift").value),white:Number($("cutoutWhite").value),
                strokes:state.strokes,assetId:state.assetId};
    if (state.output) edge.output=state.output;
    return edge;
  }
  async function updateCutout() {
    const state=cutoutSession;if (!state) return;
    invalidateCutout(state);
    const revision=state.revision;
    $("cutoutMessage").textContent="切り抜きを確認中…";
    try {
      state.output=readCutoutOutput();
      const edge={...cutoutEdge(state),compare:$("cutoutCompare").checked};
      const parts=await (await post("cutout-review",{...state.recipe,cutoutEdge:edge})).formData();
      const blob=parts.get("result"), original=parts.get("original"), maskId=await parts.get("maskId").text();
      if (cutoutSession!==state || revision!==state.revision) return;
      state.url=cutoutImage.src=URL.createObjectURL(blob);
      if (original) state.originalUrl=cutoutOriginal.src=URL.createObjectURL(original);
      await Promise.all(original ? [cutoutImage.decode(),cutoutOriginal.decode()] : [cutoutImage.decode()]);
      if (cutoutSession!==state || revision!==state.revision) return;
      const transparent=!state.output || state.output.background==="transparent";
      $("cutoutSave").textContent=transparent?"この透過PNGを保存":"このPNGを保存";
      $("cutoutCopy").textContent=transparent?"透過PNGをコピー":"PNGをコピー";
      state.blob=blob;state.maskId=maskId;cutoutImage.hidden=false;cutoutDisplay();showCutoutComparison();
      syncCutoutBatchButton(state);
      $("cutoutCopy").disabled=$("cutoutSave").disabled=$("cutoutRecord").disabled=false;
      $("cutoutMessage").textContent=cutoutImage.naturalWidth+" × "+cutoutImage.naturalHeight+" px";
      const saved=state.photo.savedCutout;
      if (state.assetId && saved) {
        const changed=edge.shift!==saved.shift || edge.white!==saved.white ||
                      ["mode","background","width","height","padding"].some(k=>edge.output?.[k]!==saved.output?.[k]) ||
                      edge.strokes.length!==saved.strokes.length || edge.strokes.at(-1)!==saved.strokes.at(-1);
        $("cutoutRecordStatus").textContent=changed ? "手直しは未記録です" : "記録した切り抜きを表示しています";
      }
    } catch(error) {
      if (cutoutSession===state && revision===state.revision) $("cutoutMessage").textContent=friendly(error);
    } finally {
      if (cutoutSession===state && revision===state.revision) $("cutoutBrushOpen").disabled=false;
    }
  }
  bind("cutoutReviewOpen", () => {
    const photo=currentPhoto(), recipe=settings(), saved=photo.savedCutout;
    const resumed=compatibleCutout(photo,recipe);
    $("cutoutBatchStatus").hidden=true;
    cutoutSession={photo,recipe:{...recipe,token},name:fileName.replace(/\.[^.]+$/,"")+"_cutout.png",
                   assetId:resumed?saved.assetId:null,strokes:resumed?saved.strokes.slice():[],redo:[],revision:0};
    $("cutoutShift").value=resumed?saved.shift:0;
    $("cutoutWhite").value=resumed?saved.white:0;
    setCutoutOutput(resumed?saved.output:null);
    $("cutoutOutputDetails").open=false;
    try { $("cutoutOutputPresetLoad").disabled=localStorage.getItem(cutoutPresetKey)===null; }
    catch (_) { $("cutoutOutputPresetLoad").disabled=true; }
    $("cutoutCompare").checked=false;$("cutoutSplit").value=50;$("cutoutFresh").hidden=!resumed;
    $("cutoutRecordStatus").textContent=resumed?"記録した切り抜きから再開しました":saved?"構図が変わりました。この構図で記録すると前の記録を置き換えます。":"";
    cutoutDialog.showModal();updateCutout();
  });
  $("cutoutFresh").onclick=()=>{
    const s=cutoutSession;if (!s) return;
    s.assetId=null;s.strokes=[];s.redo=[];
    $("cutoutShift").value=$("cutoutWhite").value=0;
    $("cutoutRecordStatus").textContent="新しい切り抜きを記録すると前の記録を置き換えます。";
    $("cutoutFresh").hidden=true;updateCutout();
  };
  bind("cutoutRecord",async()=>{
    const s=cutoutSession;if (!s?.blob || $("cutoutRecord").disabled) return;
    const revision=s.revision, prior=s.photo.savedCutout;
    const saved={...cutoutEdge(s),assetId:s.maskId,fingerprint:s.photo.fingerprint,framing:framing(s.recipe)};
    const request=Symbol();s.photo.cutoutRecordRequest=request;
    $("cutoutRecord").disabled=true;
    try {
      await post("cutout-record",{token:s.photo.token,assetId:saved.assetId});
      if (s.photo.cutoutRecordRequest!==request || s.photo.savedCutout!==prior) return;
      s.photo.savedCutout=saved;
      if (cutoutSession===s && revision===s.revision) {s.recipe.savedCutout=saved;s.assetId=saved.assetId;}
      if (photos[photoIndex]===s.photo && readyPhotoToken===s.photo.token) {
        recordHistory();clearTimeout(recipeSaveTimer);recipeSaveTimer=0;
        await writePhotoRecipe(s.photo,settings());
      } else {
        s.photo.recipe={...s.photo.recipe,savedCutout:saved};
        await writePhotoRecipe(s.photo,s.photo.recipe);
      }
      if (cutoutSession===s && revision===s.revision) {
        $("cutoutFresh").hidden=false;$("cutoutRecordStatus").textContent="この写真に切り抜きを記録しました";
      }
    } catch(error) {if (cutoutSession===s) $("cutoutRecordStatus").textContent=friendly(error);}
    finally {if (cutoutSession===s && revision===s.revision) $("cutoutRecord").disabled=false;}
  });
  async function loadCutoutBrushImages(cutout,viewport) {
    const cutoutEdge={shift:cutout.shift ?? Number($("cutoutShift").value),assetId:cutout.assetId,viewport};
    const response=await post("cutout-brush-reference",{...cutout.recipe,cutoutEdge});
    const parts=await response.formData();
    const size=JSON.parse(await parts.get("size").text());
    return Promise.all([createImageBitmap(parts.get("photo")),createImageBitmap(parts.get("mask")),size]);
  }
  bind("cutoutBrushOpen", () => {
    const cutout=cutoutSession;
    if (!cutout || $("cutoutBrushOpen").disabled) return;
    const strokes=cutout.strokes.slice();
    const s={cutout,revision:cutout.revision,strokes,points:strokes.reduce((n,stroke)=>n+stroke.points.length,0)};
    return openMaskBrush(s, () => loadCutoutBrushImages(cutout));
  });
  $("cutoutShift").onchange = $("cutoutWhite").onchange = updateCutout;
  bindPreviewBackdrop($("cutoutBackdrop"), $("cutoutBackdropColor"), $("cutoutScroll"));
  $("cutoutZoom").onchange = cutoutDisplay;
  $("cutoutClose").onclick = () => cutoutDialog.close();
  bind("cutoutCopy", async () => {
    const state=cutoutSession, revision=state?.revision;
    if (!state?.blob || $("cutoutCopy").disabled) return;
    $("cutoutCopy").disabled=true;
    try {
      await copyPng(() => state.blob);
      if (cutoutSession===state && revision===state.revision) $("cutoutMessage").textContent="PNGをコピーしました";
    } catch(error) {
      if (cutoutSession===state && revision===state.revision) $("cutoutMessage").textContent=friendly(error);
    } finally {
      if (cutoutSession===state && revision===state.revision) $("cutoutCopy").disabled=false;
    }
  });
  $("cutoutSave").onclick = () => {
    if (!cutoutSession?.url || $("cutoutSave").disabled) return;
    const a = document.createElement("a");
    a.href = cutoutSession.url;
    a.download = cutoutSession.name;
    a.click();
  };
  cutoutDialog.addEventListener("close", () => {
    if (cutoutDialog.open) return;
    if (cutoutSession) {
      cutoutSession.batch?.abort();
      clearCutoutImages(cutoutSession);
    }
    cutoutSession = null;
  });
  cutoutDialog.addEventListener("keydown", e => e.stopPropagation());

  const proofDialog=$("proofDialog"), proofCanvas=$("proofCanvas");
  let proof=null;
  function scaleProof() {
    const actual=$("proofZoom").value==="actual";
    proofCanvas.style.maxWidth=proofCanvas.style.maxHeight=actual?"none":"100%";
    proofCanvas.style.width=actual ? proofCanvas.width/devicePixelRatio+"px" : "auto";
    proofCanvas.style.height=actual ? proofCanvas.height/devicePixelRatio+"px" : "auto";
    proofCanvas.style.backgroundColor=$("proofBg").value;
  }
  function drawProof(state) {
    if (!state.image || proof!==state) return;
    const ctx=proofCanvas.getContext("2d");
    ctx.clearRect(0,0,proofCanvas.width,proofCanvas.height);ctx.drawImage(state.image,0,0);
    if (state.drag) drawClientLayerStroke(ctx,state.drag.stroke,proofCanvas.width,proofCanvas.height,true);
  }
  async function loadProof(state) {
    const revision=++state.revision; state.loading=true;
    $("proofStatus").textContent="境界を表示中…";
    try {
      const res=await post("layer-proof",{...settings(),token:state.token,layerId:state.layer.id});
      const image=await createImageBitmap(await res.blob());
      if (proof!==state || revision!==state.revision) {image.close();return;}
      state.image?.close();state.image=image;
      proofCanvas.width=image.width;proofCanvas.height=image.height;
      scaleProof();drawProof(state);$("proofStatus").textContent="マスクを直す位置をブラシでなぞってください";
    } catch(error) {
      if(proof===state){state.image?.close();state.image=null;proofCanvas.width=1;$("proofStatus").textContent=friendly(error);}
    } finally {if(revision===state.revision)state.loading=false;}
  }
  function commitProof(state) {
    refreshLayerUI();recordHistory();queueLayerCommit();loadProof(state);
    $("proofUndo").disabled=!state.history.length;
  }
  bind("proofOpen",()=>{
    const layer=imageLayers[layerIndex];if(!layer || !readyPhotoToken)return;
    proof={layer,token,revision:0,history:[]};
    $("proofTitle").textContent=layer.name+"　マスクの境界";
    $("proofSize").value=$("layerMaskSize").value; $("proofUndo").disabled=true;
    proofCanvas.width=1;proofCanvas.height=1;proofDialog.showModal();loadProof(proof);
  });
  $("proofClose").onclick=()=>proofDialog.close();
  proofDialog.addEventListener("close",()=>{proof?.image?.close();proof=null;});
  proofDialog.addEventListener("keydown",e=>e.stopPropagation());
  $("proofBg").onchange=$("proofZoom").onchange=scaleProof;
  const proofPos=e=>{
    const r=proofCanvas.getBoundingClientRect();
    return [clamp((e.clientX-r.left)/r.width,0,1),clamp((e.clientY-r.top)/r.height,0,1)];
  };
  proofCanvas.onpointerdown=e=>{
    if(e.button!==0 || !proof?.image || proof.drag || proof.loading)return;
    try {
      const size=clamp(Number($("proofSize").value)||3,.2,30)/100;
      proof.drag=startMaskStroke(proof.layer,proofPos(e),$("proofBrush").value==="erase",size);
      proof.drag.pointer=e.pointerId;proofCanvas.setPointerCapture(e.pointerId);drawProof(proof);e.preventDefault();
    } catch(error){$("proofStatus").textContent=friendly(error);}
  };
  proofCanvas.onpointermove=e=>{
    if(proof?.drag?.pointer!==e.pointerId)return;
    const {stroke,total}=proof.drag, pos=proofPos(e), last=stroke.points.at(-1);
    if(stroke.points.length<1024 && total+stroke.points.length<12000 && Math.hypot(pos[0]-last[0],pos[1]-last[1])>.0005){
      stroke.points.push(pos);drawProof(proof);
    }
  };
  proofCanvas.onpointerup=e=>{
    if(proof?.drag?.pointer!==e.pointerId)return;
    const {stroke}=proof.drag, layer=proof.layer;proof.drag=null;
    proof.history.push({created:!layer.mask,enabled:layer.mask?.enabled});
    if(!layer.mask)layer.mask={enabled:true,invert:false,strokes:[]};
    layer.mask.enabled=true;
    if(layer.mask.invert)stroke.erase=!stroke.erase;
    layer.mask.strokes.push(stroke);commitProof(proof);
  };
  proofCanvas.onpointercancel=e=>{
    if(proof?.drag?.pointer===e.pointerId){proof.drag=null;drawProof(proof);}
  };
  $("proofUndo").onclick=()=>{
    if(!proof || !proof.history.length || proof.drag)return;
    const previous=proof.history.pop(), layer=proof.layer;
    layer.mask.strokes.pop();
    if(previous.created)layer.mask=null;
    else layer.mask.enabled=previous.enabled;
    commitProof(proof);
  };

  bind("exportLayeredPSD", async () => {
    const photo = currentPhoto(), btn = $("exportLayeredPSD");
    if (photo.offline || "label" in btn.dataset) return;
    setBusy(btn, "PSDを作成中…");
    try {
      const response = await post("export-layered-psd", {...settings(), token:photo.token});
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = (photo.name.replace(/\.[^.]+$/, "") || "picture") + "_layers.psd";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      $("status").textContent = "編集用PSDを保存しました";
    } finally {
      clearBusy(btn);
      btn.disabled = !token || readyPhotoToken !== token || !!photos[photoIndex]?.offline;
    }
  });

  bind("projectSave", async () => {
    if (!token || readyPhotoToken !== token) return;
    const name = fileName, btn = $("projectSave");
    btn.disabled = true;
    try {
      const response = await post("project/save", {token, recipe: settings()});
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name.replace(/\.[^.]+$/, "") + ".picturekit.zip"; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      $("status").textContent = "作品を保存しました";
    } finally { btn.disabled = !token || readyPhotoToken !== token; }
  });
  bind("projectFile", async () => {
    const input = $("projectFile"), file = input.files[0];
    input.value = "";
    if (!file) return;
    const data = await (await post("project/open", file, true)).json();
    const lut = data.recipe?.lut;
    if (lut && ![...$("lutSelect").options].some(o => o.value === lut)) $("lutSelect").add(new Option(lut, lut));
    addOpenedPhoto(data); selectPhoto(photos.length - 1);
  }, "change");
})();
