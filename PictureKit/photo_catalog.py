"""Persistent index of user-registered photo folders. Originals stay in place."""
import hashlib
import json
import os
from collections import defaultdict
from contextlib import closing
from pathlib import Path
import sqlite3

import tifffile
from PIL import Image


# 現像できるRAW。機種を増やすときはここに足す（index.htmlのacceptとIMAGE_EXTも）
RAW_EXTENSIONS = {".pef", ".dng", ".arw"}


# Only global adjustments that can be carried to a different composition.
DEVELOP_GROUPS = {
    "tone": ("明暗", ("contrast", "highlights", "shadows", "whites", "blacks")),
    "curves": ("トーンカーブ", ("curves",)),
    "color": ("カラー・白黒ミキサー", ("vibrance", "saturation", "monochrome", "mixer", "bwMix")),
    "grading": ("カラーグレーディング", ("grading", "gradeBlending", "gradeBalance")),
    "texture": ("質感・粒状感", ("texture", "clarity", "dehaze", "grain")),
    "noise": ("ノイズ低減", ("luminanceNoise", "colorNoise")),
    "exposure": ("露出", ("exposure",)),
    "wb": ("ホワイトバランス", ("temperature", "tint", "wbModel")),
    "lut": ("3D LUT", ("lut", "lutAmount")),
    "profile": ("カメラプロファイル", ("cameraProfile",)),
    "optics": ("周辺減光・フリンジ軽減", ("vignette", "defringe", "defringeGreen")),
}


def read_exif(path):
    """撮影情報をPillowのExifで返す。ARWはPillowが画像として開けないため、
    ファイル先頭のTIFF部分だけを読む。"""
    path = Path(path)
    if path.suffix.lower() == ".arw":
        with path.open("rb") as stream:
            head = stream.read(1024 * 1024)
        if head[:4] not in (b"II*\0", b"MM\0*"):
            raise OSError("ARWの撮影情報を読めません")
        exif = Image.Exif()
        exif.load(b"Exif\0\0" + head)
        return exif
    with Image.open(path) as image:
        exif = image.getexif()
        exif.get_ifd(34665)  # ファイルを閉じる前に読み込んでおく
        return exif


def capture_info(path, *, fallback_date=False):
    """Read camera and capture time without decoding sensor pixels."""
    try:
        exif = read_exif(path)
        model, software = exif.get(272), exif.get(305)
        date = exif.get_ifd(34665).get(36867) or (exif.get(306) if fallback_date else None)
    except (OSError, SyntaxError, ValueError):
        if path.suffix.lower() not in RAW_EXTENSIONS:
            raise
        # Some PEF sensor images cannot be opened by Pillow. Their TIFF tags are still readable.
        with tifffile.TiffFile(path) as raw:
            tags = raw.pages[0].tags
            model, software = tags.valueof(272), tags.valueof(305)
            metadata = tags.valueof(34665)
            date = metadata.get("DateTimeOriginal") if isinstance(metadata, dict) else None
            if not date and fallback_date:
                date = tags.valueof(306)
    return {k: str(v or "").strip(" \t\r\n\x00") for k, v in
            (("camera", model), ("date", date), ("software", software))}


class PhotoCatalog:
    def __init__(self, database, extensions):
        self.database = database
        self.extensions = extensions

    def connect(self):
        self.database.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.database, timeout=60)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("CREATE TABLE IF NOT EXISTS folders (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT UNIQUE NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS photos (
            id INTEGER PRIMARY KEY AUTOINCREMENT, folder INTEGER REFERENCES folders ON DELETE CASCADE,
            relative TEXT NOT NULL, stamp INTEGER, size INTEGER, camera TEXT, date TEXT,
            UNIQUE(folder, relative))""")
        db.execute("""CREATE TABLE IF NOT EXISTS catalog_media (
            photo INTEGER PRIMARY KEY REFERENCES photos ON DELETE CASCADE,
            fingerprint TEXT NOT NULL, legacy TEXT NOT NULL, thumbnail BLOB)""")
        db.execute("""CREATE TABLE IF NOT EXISTS saved_searches (
            name TEXT PRIMARY KEY NOT NULL, folder INTEGER REFERENCES folders ON DELETE CASCADE,
            query TEXT NOT NULL, keyword TEXT NOT NULL, min_stars INTEGER NOT NULL, pick TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS photo_pairs (
            raw_path TEXT PRIMARY KEY, raw_digest TEXT NOT NULL, jpeg_path TEXT UNIQUE, jpeg_digest TEXT)""")
        db.execute("CREATE TABLE IF NOT EXISTS jpeg_software (fingerprint TEXT PRIMARY KEY, software TEXT NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS offline_previews (fingerprint TEXT PRIMARY KEY, data BLOB NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS develop_presets (
            id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL,
            groups_json TEXT NOT NULL, settings_json TEXT NOT NULL)""")
        return db

    @staticmethod
    def index_media(db, photo_id, path, stamp, size):
        with path.open("rb") as stream:
            prefix = stream.read(4 * 1024 * 1024)
            digest = hashlib.sha256(prefix)
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        stat = path.stat()
        if (stamp, size) != (stat.st_mtime_ns, stat.st_size):
            raise ValueError("写真が変更されました。フォルダを再走査してください")
        legacy = hashlib.sha256(prefix + str(size).encode()).hexdigest()[:32]
        db.execute("INSERT OR REPLACE INTO catalog_media(photo,fingerprint,legacy) VALUES(?,?,?)",
                   (photo_id, digest.hexdigest(), legacy))

    @staticmethod
    def metadata(path):
        try:
            info = capture_info(path, fallback_date=True)
            date = info["date"]
            return info["camera"], date[:10].replace(":", "-") + date[10:19]
        except (OSError, ValueError, TypeError, IndexError, SyntaxError, Image.DecompressionBombError):
            return "", ""

    def scan(self, path):
        root = Path(path).expanduser()
        if not root.is_absolute() or not root.is_dir():
            raise ValueError("接続されている写真フォルダの絶対パスを指定してください")
        root = root.resolve()

        def failed(error):
            raise error

        with closing(self.connect()) as db, db:
            db.execute("INSERT OR IGNORE INTO folders(path) VALUES(?)", (str(root),))
            folder = db.execute("SELECT id FROM folders WHERE path=?", (str(root),)).fetchone()[0]
            overlaps = [(r["id"], Path(r["path"])) for r in db.execute("SELECT id,path FROM folders WHERE id<>?", (folder,))
                        if Path(r["path"]).is_relative_to(root) or root.is_relative_to(r["path"])]

            def aliases(path):
                # A parent and its registered subfolder can refer to the same file.
                for other_id, other_root in overlaps:
                    if path.is_relative_to(other_root):
                        yield other_id, str(path.relative_to(other_root))

            old = {r["relative"]: r for r in db.execute(
                "SELECT relative, stamp, size, camera, photo FROM photos LEFT JOIN catalog_media ON photo=id WHERE folder=?", (folder,))}
            count = 0
            for directory, dirs, files in os.walk(root, onerror=failed):
                dirs[:] = [d for d in dirs if not d.startswith(".") and not (Path(directory) / d).is_symlink()]
                for name in files:
                    path = Path(directory) / name
                    if name.startswith(".") or path.suffix.lower() not in self.extensions or path.is_symlink() or not path.is_file():
                        continue
                    stat = path.stat()
                    rel = str(path.relative_to(root))
                    count += 1
                    previous = old.pop(rel, None)
                    if (previous and previous["photo"] is not None and
                            (previous["stamp"],previous["size"]) == (stat.st_mtime_ns,stat.st_size)):
                        # Repair legacy RAW metadata on rescan without rehashing unchanged originals.
                        camera = previous["camera"] or ""
                        if path.suffix.lower() in RAW_EXTENSIONS and (not camera or "\x00" in camera):
                            camera, date = self.metadata(path)
                            db.execute("UPDATE photos SET camera=?, date=? WHERE id=?", (camera,date,previous["photo"]))
                        continue
                    camera, date = self.metadata(path)
                    db.execute("""INSERT INTO photos(folder,relative,stamp,size,camera,date) VALUES(?,?,?,?,?,?)
                        ON CONFLICT(folder,relative) DO UPDATE SET stamp=excluded.stamp,size=excluded.size,
                        camera=excluded.camera,date=excluded.date""", (folder, rel, stat.st_mtime_ns, stat.st_size, camera, date))
                    photo_id = db.execute("SELECT id FROM photos WHERE folder=? AND relative=?", (folder, rel)).fetchone()[0]
                    self.index_media(db, photo_id, path, stat.st_mtime_ns, stat.st_size)
                    for alias in aliases(path):
                        twin = db.execute("SELECT id FROM photos WHERE folder=? AND relative=?", alias).fetchone()
                        if twin is not None:
                            db.execute("UPDATE photos SET stamp=?,size=?,camera=?,date=? WHERE id=?",
                                       (stat.st_mtime_ns, stat.st_size, camera, date, twin[0]))
                            db.execute("""INSERT OR REPLACE INTO catalog_media(photo,fingerprint,legacy)
                                        SELECT ?,fingerprint,legacy FROM catalog_media WHERE photo=?""", (twin[0], photo_id))
            for rel in old:
                db.executemany("DELETE FROM photos WHERE folder=? AND relative=?", aliases(root / rel))
            db.executemany("DELETE FROM photos WHERE folder=? AND relative=?", ((folder, rel) for rel in old))
        return {"count": count, "folder": folder}

    def remove(self, folder):
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM folders WHERE id=?", (folder,))

    def preset_values(self, preset_id):
        if type(preset_id) is not int or preset_id < 1:
            raise ValueError("現像プリセットを選び直してください")
        with closing(self.connect()) as db:
            row = db.execute("SELECT settings_json FROM develop_presets WHERE id=?", (preset_id,)).fetchone()
        if not row:
            raise ValueError("現像プリセットを選び直してください")
        return json.loads(row["settings_json"])

    def develop_presets(self, request):
        action = request.get("action", "list")
        with closing(self.connect()) as db, db:
            if action == "save":
                name = request.get("name")
                groups = request.get("groups")
                values = request.get("values")
                if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
                    raise ValueError("プリセット名は1〜80文字で入力してください")
                if (not isinstance(groups, list) or not groups or
                        any(not isinstance(g,str) or g not in DEVELOP_GROUPS for g in groups)):
                    raise ValueError("保存する補正を選んでください")
                groups = list(dict.fromkeys(groups))
                fields = [key for group in groups for key in DEVELOP_GROUPS[group][1]]
                if not isinstance(values, dict) or not all(key in values for key in fields):
                    raise ValueError("選択した補正の設定が不足しています")
                patch = {key: values[key] for key in fields}
                try:
                    db.execute("INSERT INTO develop_presets(name,groups_json,settings_json) VALUES(?,?,?)",
                               (name.strip(), json.dumps(groups), json.dumps(patch, allow_nan=False)))
                except sqlite3.IntegrityError as error:
                    raise ValueError("同じ名前の現像プリセットがあります") from error
            elif action == "delete":
                preset_id = request.get("id")
                if type(preset_id) is not int or preset_id < 1:
                    raise ValueError("削除する現像プリセットを選んでください")
                db.execute("DELETE FROM develop_presets WHERE id=?", (preset_id,))
            elif action != "list":
                raise ValueError("現像プリセットの操作が不正です")
            presets = [{"id":r["id"], "name":r["name"], "groups":json.loads(r["groups_json"]),
                        "values":json.loads(r["settings_json"])}
                       for r in db.execute("SELECT * FROM develop_presets ORDER BY name COLLATE NOCASE,id")]
        return {"groups":[{"id":key,"label":label,"fields":fields}
                          for key,(label,fields) in DEVELOP_GROUPS.items()], "presets":presets}

    def save_search(self, name, fields):
        name = str(name).strip()
        if not 1 <= len(name) <= 80:
            raise ValueError("検索条件に1〜80文字の名前を付けてください")
        folder = int(fields.get("folder", 0))
        stars, pick = int(fields.get("min_stars", 0)), fields.get("pick", "all")
        if not 0 <= stars <= 5 or pick not in ("all", "", "pick", "reject"):
            raise ValueError("星・採否の条件を確認してください")
        query, keyword = (str(fields.get(key, "")).strip() for key in ("query", "keyword"))
        with closing(self.connect()) as db, db:
            if folder and not db.execute("SELECT 1 FROM folders WHERE id=?", (folder,)).fetchone():
                raise ValueError("登録フォルダが見つかりません")
            try:
                db.execute("INSERT INTO saved_searches VALUES (?,?,?,?,?,?)",
                           (name, folder or None, query, keyword, stars, pick))
            except sqlite3.IntegrityError as error:
                raise ValueError("この名前の検索条件はすでにあります") from error

    def delete_search(self, name):
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM saved_searches WHERE name=?", (name,))

    @staticmethod
    def pairs(db):
        """Only pair reciprocal, unambiguous matches automatically. Keep physical aliases together."""
        groups = defaultdict(lambda: ([], []))
        for row in db.execute("""SELECT min(p.id) AS id, f.path || '/' || p.relative AS path,
                p.camera,p.date,p.stamp,p.size,m.fingerprint,sw.software FROM photos p JOIN folders f ON f.id=p.folder
                JOIN catalog_media m ON m.photo=p.id LEFT JOIN jpeg_software sw ON sw.fingerprint=m.fingerprint GROUP BY f.path || '/' || p.relative"""):
            path = Path(row["path"])
            ext = path.suffix.lower()
            if ext in RAW_EXTENSIONS | {".jpg", ".jpeg"}:
                groups[path.stem.casefold()][0 if ext in RAW_EXTENSIONS else 1].append(dict(row))
        choices = {r["raw_path"]: r for r in db.execute("SELECT * FROM photo_pairs")}
        details, owners = {}, {}
        for raws, jpegs in groups.values():
            if not raws or not jpegs:
                continue
            for jpeg in jpegs:
                path = Path(jpeg["path"])
                if jpeg["software"] is None and path.is_file() and path.resolve() == path:
                    try:
                        stat = path.stat()
                        if (stat.st_mtime_ns,stat.st_size) == (jpeg["stamp"],jpeg["size"]):
                            with Image.open(path) as source:
                                jpeg["software"] = str(source.getexif().get(305) or "")
                            db.execute("INSERT OR IGNORE INTO jpeg_software VALUES (?,?)",(jpeg["fingerprint"],jpeg["software"]))
                    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
                        pass
                software = (jpeg["software"] or "").casefold()
                jpeg["edited"] = any(name in software for name in ("adobe","lightroom","photoshop","picturekit","capture one","darktable","gimp","affinity","dxo"))
            candidates = {}
            for raw in raws:
                def compatible(jpeg):
                    for field in ("camera","date"):
                        a, b = raw[field] or "", jpeg[field] or ""
                        if field == "date" and min(len(a),len(b)) == 10:
                            a, b = a[:10], b[:10]
                        if a and b and a.casefold() != b.casefold():
                            return False
                    return True
                candidates[raw["path"]] = [j for j in jpegs if compatible(j)]
            for raw in raws:
                path = raw["path"]
                saved = choices.get(path)
                if saved and saved["raw_digest"] == raw["fingerprint"]:
                    match = next((j for j in candidates[path] if j["path"] == saved["jpeg_path"]
                                  and j["fingerprint"] == saved["jpeg_digest"]), None)
                    if match:
                        owners[match["path"]] = path
            possible = defaultdict(list)
            for raw in raws:
                path = raw["path"]
                for jpeg in candidates[path]:
                    possible[jpeg["path"]].append(path)
            for raw in raws:
                path = raw["path"]
                options = [j for j in candidates[path] if owners.get(j["path"],path) == path]
                match = next((j for j in options if owners.get(j["path"]) == path), None)
                if not match and len(options) == 1:
                    j = options[0]
                    if (not j["edited"] and len(possible[j["path"]]) == 1 and raw["camera"] and j["camera"]
                            and len(raw["date"] or "") == 19 and raw["date"] == j["date"]):
                        match = j
                        owners[j["path"]] = path
                if options:
                    details[path] = {"pair": match, "pairOptions": options}
        return details, owners

    def pair_for(self, photo_id):
        with closing(self.connect()) as db, db:
            path = db.execute("SELECT path || '/' || relative FROM photos JOIN folders ON folder=folders.id WHERE photos.id=?", (photo_id,)).fetchone()
            return self.pairs(db)[0].get(path[0], {}) if path else {}

    def pair(self, raw_id, raw_digest, jpeg_id, jpeg_digest):
        raw = self.media(raw_id)
        path = str(Path(raw["path"]) / raw["relative"])
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            options = self.pairs(db)[0].get(path, {}).get("pairOptions", [])
            jpeg = next((j for j in options if j["id"] == jpeg_id and j["fingerprint"] == jpeg_digest), None)
            current = db.execute("SELECT fingerprint FROM catalog_media WHERE photo=?", (raw_id,)).fetchone()
            if not current or current[0] != raw_digest or not jpeg:
                raise ValueError("ペア候補が変わりました。カタログを開き直してください")
            db.execute("DELETE FROM photo_pairs WHERE raw_path=? OR jpeg_path=?", (path,jpeg["path"]))
            db.execute("INSERT INTO photo_pairs VALUES (?,?,?,?)", (path,raw_digest,jpeg["path"],jpeg_digest))

    def offline_data(self, fingerprint):
        with closing(self.connect()) as db:
            row = db.execute("SELECT data FROM offline_previews WHERE fingerprint=?", (fingerprint,)).fetchone()
            return row[0] if row else None

    def set_offline(self, fingerprint, data):
        with closing(self.connect()) as db, db:
            if data is None:
                db.execute("DELETE FROM offline_previews WHERE fingerprint=?", (fingerprint,))
            else:
                db.execute("INSERT OR REPLACE INTO offline_previews VALUES (?,?)", (fingerprint, data))

    def browse(self, query="", folder=0, offset=0, review=None, min_stars=0, pick="all",
               chronological=False, keyword="", collection="", group_pairs=True):
        with closing(self.connect()) as db, db:
            searches = {r["name"]: dict(r) for r in db.execute(
                "SELECT name,COALESCE(folder,0) AS folder,query,keyword,min_stars,pick FROM saved_searches ORDER BY name")}
            if collection:
                if collection not in searches:
                    raise ValueError("保存した検索条件が見つかりません")
                f = searches[collection]
                folder, query, keyword, min_stars, pick = (f[k] for k in ("folder","query","keyword","min_stars","pick"))
            keyword = keyword.strip().casefold()
            folders = [dict(r) for r in db.execute("SELECT * FROM folders ORDER BY path")]
            for f in folders:
                f["online"] = Path(f["path"]).is_dir()
            # Backfill catalogs created before the contact sheet was introduced.
            for f in folders:
                if not f["online"]:
                    continue
                if chronological:
                    older = db.execute("SELECT id,relative,stamp,size FROM photos WHERE folder=? AND length(date)=10", (f["id"],)).fetchall()
                    for row in older:
                        path = Path(f["path"]) / row["relative"]
                        if path.resolve() == path and path.is_file() and path.stat().st_mtime_ns == row["stamp"]:
                            _, captured = self.metadata(path)
                            if len(captured) > 10:
                                db.execute("UPDATE photos SET date=? WHERE id=?", (captured, row["id"]))
                missing = db.execute("""SELECT id,relative,stamp,size FROM photos
                    LEFT JOIN catalog_media ON photo=id WHERE folder=? AND photo IS NULL""", (f["id"],)).fetchall()
                for row in missing:
                    path = Path(f["path"]) / row["relative"]
                    if path.resolve() == path and path.is_file():
                        stat = path.stat()
                        if (row["stamp"], row["size"]) == (stat.st_mtime_ns, stat.st_size):
                            self.index_media(db, row["id"], path, row["stamp"], row["size"])
            details, owners = self.pairs(db)
            offline = {r[0] for r in db.execute("SELECT fingerprint FROM offline_previews")}
            roots = {f["id"]: f["path"] for f in folders}
            sql = """SELECT min(p.id) AS id,p.relative,p.folder,p.camera,p.date,m.fingerprint,m.legacy
                FROM photos p JOIN folders f ON f.id=p.folder LEFT JOIN catalog_media m ON m.photo=p.id
                WHERE (?=0 OR p.folder=?)
                GROUP BY f.path || '/' || p.relative"""
            sql += " ORDER BY p.date='',p.date,f.path,p.relative" if chronological else " ORDER BY p.date DESC,f.path,p.relative"
            photos, count = [], 0
            for entry in db.execute(sql, (folder, folder)):
                row = dict(entry)
                path = str(Path(roots[row["folder"]]) / row["relative"])
                owner = owners.get(path)
                if group_pairs and owner and (not folder or Path(owner).is_relative_to(roots[row["folder"]])):
                    continue
                detail = details.get(path, {})
                paired_name = (detail.get("pair") or {}).get("path", "") if group_pairs else ""
                if query and query.casefold() not in " ".join((path, row["camera"] or "", row["date"] or "", paired_name)).casefold():
                    continue
                visible = offset <= count < offset + 100
                if visible or min_stars or pick != "all" or keyword:
                    rating, flag, tags = review(row) if review and row["fingerprint"] else (0, "", ())
                    if keyword and not any(tag.casefold() == keyword for tag in tags):
                        continue
                    if rating < min_stars or (pick != "all" and flag != pick):
                        continue
                    row.update(rating=rating, pick=flag)
                if visible:
                    row.update(detail, offlinePreview=row["fingerprint"] in offline)
                    row.pop("legacy")
                    photos.append(row)
                count += 1
            return {"folders": folders, "photos": photos, "count": count, "collections": searches}

    def media(self, photo_id):
        with closing(self.connect()) as db:
            row = db.execute("""SELECT p.relative,p.camera,m.fingerprint,m.legacy,p.stamp,p.size,f.path FROM catalog_media m
                             JOIN photos p ON p.id=m.photo JOIN folders f ON f.id=p.folder WHERE photo=?""", (photo_id,)).fetchone()
        if not row:
            raise ValueError("フォルダを接続して再走査してください")
        if Path(row["path"]).is_dir():
            self.checked_path(row)
        return dict(row)

    @staticmethod
    def checked_path(row):
        path = Path(row["path"]) / row["relative"]
        if path.resolve() != path or not path.is_file():
            raise ValueError("元写真が見つかりません。フォルダの接続を確認してください")
        stat = path.stat()
        if (stat.st_mtime_ns, stat.st_size) != (row["stamp"], row["size"]):
            raise ValueError("元写真が変更されました。フォルダを再走査してください")
        return path

    def thumbnail(self, photo_id, make_thumbnail):
        with closing(self.connect()) as db, db:
            row = db.execute("SELECT thumbnail, fingerprint FROM catalog_media WHERE photo=?", (photo_id,)).fetchone()
            if not row:
                raise ValueError("サムネイルがありません")
            if row["thumbnail"] is not None:
                return row["thumbnail"]
            data = make_thumbnail(self.source(photo_id))
            updated = db.execute("UPDATE catalog_media SET thumbnail=? WHERE photo=? AND fingerprint=?",
                                 (data, photo_id, row["fingerprint"]))
            if not updated.rowcount:
                raise ValueError("カタログを読み直してください")
            return data

    def source(self, photo_id):
        with closing(self.connect()) as db:
            row = db.execute("""SELECT f.path,p.relative,p.stamp,p.size FROM photos p JOIN folders f ON f.id=p.folder
                                WHERE p.id=?""", (photo_id,)).fetchone()
        if not row:
            raise ValueError("カタログを再読み込みしてください")
        return self.checked_path(row)
