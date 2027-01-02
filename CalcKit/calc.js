// CalcKit エンジン — 表計算（式・書式・入出力・キット連携）
// evalは使わない（式は自前のトークナイザ＋Prattパーサで評価）
(function(){
'use strict';

const PARAMS=new URLSearchParams(location.search);
const READONLY=PARAMS.get('readonly')==='1';
const REVIEW=PARAMS.get('review')==='1';
const EMBED=PARAMS.get('embed')==='1';

// ==== アドレス変換 ====
function colName(i){ let s=''; i++; while(i>0){ i--; s=String.fromCharCode(65+i%26)+s; i=Math.floor(i/26);} return s; }
function colIndex(name){ let n=0; for(const ch of name) n=n*26+(ch.charCodeAt(0)-64); return n-1; }
function addrOf(r,c){ return colName(c)+(r+1); }
const colNameList=[];                   // 列番号→列名の控え（全セルを回る描画用）
function colNames(n){ while(colNameList.length<n) colNameList.push(colName(colNameList.length)); return colNameList; }
const REF_RE=/(\$?)([A-Z]+)(\$?)([0-9]+)/g;
function parseAddr(a){ const m=/^(\$?)([A-Z]+)(\$?)([0-9]+)$/.exec(a); if(!m) return null;
  return {c:colIndex(m[2]), r:parseInt(m[4],10)-1, absC:m[1]==='$', absR:m[3]==='$'}; }

// ==== ドキュメント（マルチシート） ====
const STORE_NS=PARAMS.get('ns')||'';   // 埋め込みごとに保存領域を分ける（1ページに複数のreview埋め込みを置くため）
const STORAGE_KEY=(REVIEW?'calckit_review_v12':'calckit_v1')+(STORE_NS?'_'+STORE_NS:'');
let restoredDocument=false;
let doc=null;           // {name, sheets:[{name,rows,cols,colW,rowH,cells:{addr:{v,fmt,..}}}], active}
let vals={};            // 計算結果 "シートindex!addr" -> number|string|{e:'#..'}
let cur={r:0,c:0};      // カーソル
let selA=null;          // 選択アンカー {r,c}（nullなら単一セル）
let undoStack=[], redoStack=[];
let dirty=false;
let lastImport=null;    // 直近の .xlsx 取り込みの要約 {sheets, formulas, valued}

function newSheet(name,rows,cols){ return {name:name||'シート1',rows:rows||50,cols:cols||26,colW:{},rowH:{},cells:{}}; }
function newDoc(name,rows,cols){ return {name:name||'新しいシート',sheets:[newSheet('シート1',rows,cols)],active:0}; }
function sheet(){ return doc.sheets[doc.active]; }
function sheetIdx(name){ // シート名→index（大文字小文字を区別しない）。無ければ-1
  const t=String(name).toLowerCase();
  return doc.sheets.findIndex(s=>s.name.toLowerCase()===t);
}
const V=a=>vals[doc.active+'!'+a];    // 表示側: アクティブシートの計算結果
function normalizeDoc(d){ // 旧形式（単一シート）→ sheets形式へ移行
  if(d.sheets){ d.active=Math.min(d.active||0,d.sheets.length-1);
    d.sheets.forEach(s=>{ s.colW=s.colW||{}; s.rowH=s.rowH||{}; s.cells=s.cells||{}; }); return d; }
  return {name:d.name||'シート',active:0,
    sheets:[{name:'シート1',rows:d.rows||50,cols:d.cols||26,colW:d.colW||{},rowH:d.rowH||{},cells:d.cells||{}}]};
}
function loadDocument(raw){
  if(!raw||typeof raw!=='object'||(!raw.sheets&&!raw.cells)) throw new Error('CalcKit文書ではありません');
  const cloned=JSON.parse(JSON.stringify(raw));
  doc=normalizeDoc(cloned);
  if(!doc.sheets.length) throw new Error('シートがありません');
  undoStack=[]; redoStack=[]; cur={r:0,c:0}; selA=null; dirty=false;
  astCache.clear(); recalc(); buildGrid(); setName(doc.name);
  if($('bsave')) $('bsave').classList.remove('dirty');
  setSaveStatus(READONLY?'読み取り専用':'外部文書');
  restoredDocument=true;
  if(REVIEW)autosave();
  return true;
}
function cell(a){ return sheet().cells[a]; }
function rawOf(a){ const c=sheet().cells[a]; return c? (c.v??'') : ''; }
function canonFormula(f){ // 引用符の外だけ大文字化（参照・関数名の正規化。文字列は保持）
  let out='',q=false;
  for(const ch of f){ if(ch==='"'){ q=!q; out+=ch; } else out+=q?ch:ch.toUpperCase(); }
  return out;
}
function cellEditable(a){
  if(READONLY)return false;
  if(!REVIEW)return true;
  const current=sheet().cells[a];
  return !(current&&current.locked);
}
function setRaw(a,v){
  if(!cellEditable(a)) return false;
  const cs=sheet().cells;
  if(v===''||v==null){ const c=cs[a]; if(c){ delete c.v; cleanCell(a); } return; }
  let s=String(v);
  if(s[0]==='=') s='='+canonFormula(s.slice(1));
  (cs[a]||(cs[a]={})).v=s;
}

// ==== 式トークナイザ ====
function tokenize(src){
  const toks=[]; let i=0;
  while(i<src.length){
    const ch=src[i];
    if(ch===' '){ i++; continue; }
    if(/[0-9.]/.test(ch)){ let j=i; while(j<src.length&&/[0-9.]/.test(src[j]))j++;
      toks.push({t:'num',v:parseFloat(src.slice(i,j))}); i=j; continue; }
    if(ch==='"'){ let j=i+1,s=''; while(j<src.length){ if(src[j]==='"'){ if(src[j+1]!=='"')break; j++; } s+=src[j]; j++; }   // "" は文字の "
      toks.push({t:'str',v:s}); i=j+1; continue; }
    if(src.slice(i,i+5)==='#REF!'){ toks.push({t:'err',v:'#REF!'}); i+=5; continue; }
    if(ch==="'"){ // 'シート名'!A1（スペース等を含むシート名）
      let j=i+1,nm=''; while(j<src.length&&src[j]!=="'"){ nm+=src[j]; j++; }
      if(src[j]!=="'"||src[j+1]!=='!') throw {e:'#NAME?'};
      j+=2;
      const m=/^(\$?[A-Z]+\$?[0-9]+)/.exec(src.slice(j));
      if(!m) throw {e:'#NAME?'};
      toks.push({t:'ref',v:m[1],sheet:nm}); i=j+m[1].length; continue; }
    if(/[A-Za-z$_\u00C0-\uFFFF]/.test(ch)){ // 識別子（日本語シート名も可）
      let j=i; while(j<src.length&&/[A-Za-z0-9_.$\u00C0-\uFFFF]/.test(src[j]))j++;
      const w=src.slice(i,j);
      if(src[j]==='!'){ // シート名!A1
        const m=/^(\$?[A-Z]+\$?[0-9]+)/.exec(src.slice(j+1));
        if(!m) throw {e:'#NAME?'};
        toks.push({t:'ref',v:m[1],sheet:w}); i=j+1+m[1].length; continue; }
      const W=w.toUpperCase();
      if(parseAddr(W)) toks.push({t:'ref',v:W});
      else toks.push({t:'name',v:W});
      i=j; continue; }
    if(ch==='<'&&src[i+1]==='>'){ toks.push({t:'op',v:'<>'}); i+=2; continue; }
    if((ch==='<'||ch==='>')&&src[i+1]==='='){ toks.push({t:'op',v:ch+'='}); i+=2; continue; }
    if('+-*/^&%(),:=<>'.includes(ch)){ toks.push({t:'op',v:ch}); i++; continue; }
    throw {e:'#NAME?'};
  }
  return toks;
}

// ==== Prattパーサ ====
// 優先順位: 比較1 < &2 < +-3 < */4 < ^5(右結合) < 単項-6 < 後置%7
function parseFormula(src){
  const toks=tokenize(src); let p=0;
  function peek(){ return toks[p]; }
  function next(){ return toks[p++]; }
  function parseExpr(minBp){
    let lhs=parsePrimary();
    for(;;){
      const t=peek(); if(!t||t.t!=='op') break;
      const v=t.v;
      if(v==='%'){ next(); lhs={n:'pct',a:lhs}; continue; }
      const bp={'=':1,'<>':1,'<':1,'>':1,'<=':1,'>=':1,'&':2,'+':3,'-':3,'*':4,'/':4,'^':5}[v];
      if(bp===undefined||bp<minBp) break;
      next();
      const rhs=parseExpr(bp+1);   // Excelは ^ も左から（2^3^2=64）
      lhs={n:'bin',op:v,a:lhs,b:rhs};
    }
    return lhs;
  }
  function parsePrimary(){
    const t=next(); if(!t) throw {e:'#NAME?'};
    if(t.t==='num') return {n:'num',v:t.v};
    if(t.t==='str') return {n:'str',v:t.v};
    if(t.t==='err') throw {e:t.v};
    if(t.t==='ref'){
      if(peek()&&peek().t==='op'&&peek().v===':'){ next(); const t2=next();
        if(!t2||t2.t!=='ref') throw {e:'#NAME?'};
        return {n:'range',a:t.v,b:t2.v,s:t.sheet||null}; }
      return {n:'ref',v:t.v,s:t.sheet||null};
    }
    if(t.t==='name'){
      if(t.v==='TRUE') return {n:'num',v:1};
      if(t.v==='FALSE') return {n:'num',v:0};
      if(peek()&&peek().t==='op'&&peek().v==='('){ next();
        const args=[];
        if(peek()&&!(peek().t==='op'&&peek().v===')')){
          const arg=()=>{ const q=peek(); return q&&q.t==='op'&&(q.v===','||q.v===')')? {n:'blank'} : parseExpr(0); };   // PMT(r,n,p,,1) の空き
          args.push(arg());
          while(peek()&&peek().t==='op'&&peek().v===','){ next(); args.push(arg()); }
        }
        const cl=next(); if(!cl||cl.v!==')') throw {e:'#NAME?'};
        return {n:'call',f:t.v,args:args};
      }
      throw {e:'#NAME?'};
    }
    if(t.t==='op'&&t.v==='('){ const e=parseExpr(0); const cl=next();
      if(!cl||cl.v!==')') throw {e:'#NAME?'}; return e; }
    if(t.t==='op'&&t.v==='-') return {n:'neg',a:parseExpr(6)};
    if(t.t==='op'&&t.v==='+') return parseExpr(6);
    throw {e:'#NAME?'};
  }
  const ast=parseExpr(0);
  if(p<toks.length) throw {e:'#NAME?'};
  return ast;
}
const astCache=new Map();

// ==== 評価 ====
function isErr(v){ return v&&typeof v==='object'&&v.e; }
function toNum(v){
  if(isErr(v)) return v;
  if(typeof v==='number') return v;
  if(v==null||v==='') return 0;
  const n=parseFloat(String(v).replace(/[,¥\s]/g,''));
  return isNaN(n)? {e:'#VALUE!'} : n;
}
function rangeAddrs(a,b){
  const A=parseAddr(a),B=parseAddr(b); const out=[];
  for(let r=Math.min(A.r,B.r);r<=Math.max(A.r,B.r);r++)
    for(let c=Math.min(A.c,B.c);c<=Math.max(A.c,B.c);c++) out.push(addrOf(r,c));
  return out;
}
function numsOf(list){ // 範囲/引数リスト→数値のみ（Excel流: 文字列・空は無視）
  const out=[];
  for(const v of list){ if(isErr(v)) return v;
    if(typeof v==='number') out.push(v); }
  return out;
}
function critNum(s){ // 条件や文字セルを数として読む。全体が数・%・日付の時だけ（「3社」は3にしない）
  const t=String(s??'').trim(); if(t==='') return NaN;
  const ds=parseDateRaw(t); if(ds!=null) return ds;
  return /%$/.test(t)? Number(t.slice(0,-1).replace(/,/g,''))/100 : Number(t.replace(/,/g,''));
}
const wildCache=new Map();
function wildRe(p){ // Excelのワイルドカード: * 任意の文字列・? 任意の1文字・~ で記号そのもの
  let re=wildCache.get(p);
  if(!re){ re=new RegExp('^'+p.replace(/~([*?~])|([*?])|([.+^${}()|[\]\\])/g,(m,esc,w,sp)=>
      esc? '\\'+esc : w? (w==='*'? '[\\s\\S]*' : '[\\s\\S]') : '\\'+sp)+'$','i');
    if(wildCache.size>200) wildCache.clear(); wildCache.set(p,re); }
  return re;
}
const critCache=new Map();   // 条件の読み取りは1回だけ（家計簿のように同じ条件で何千行も見る表のため）
function readCrit(s){ let c=critCache.get(s); if(!c){ const m=/^(<>|<=|>=|<|>|=)(.*)$/.exec(s), rhs=m?m[2]:s; c={op:m?m[1]:'=',rhs,rn:critNum(rhs)}; if(critCache.size>2000) critCache.clear(); critCache.set(s,c); } return c; }
function matchCrit(v,crit){ // SUMIF/COUNTIF条件: ">=5" "<>x" "5" "文字列" "東*"
  const {op,rhs,rn}=readCrit(String(crit)), vn=(typeof v==='number')?v: isNaN(rn)||v===''? NaN : critNum(v);
  if(!isNaN(rn)&&!isNaN(vn)){
    if(op==='=')return vn===rn; if(op==='<>')return vn!==rn;
    if(op==='<')return vn<rn; if(op==='>')return vn>rn;
    if(op==='<=')return vn<=rn; return vn>=rn;
  }
  if(op!=='='&&op!=='<>') return false;                       // 数と文字の大小は比べない
  const vs=String(v??''), hit=/[*?~]/.test(rhs)? typeof v!=='number'&&vs!==''&&wildRe(rhs).test(vs) : vs.toLowerCase()===rhs.toLowerCase();
  return op==='<>'? !hit : hit;
}
const num15=x=>+x.toPrecision(15);   // Excelの有効桁（15桁）に合わせる。1.005*100=100.49999… の誤差を消す
const FUNCS={
  SUM:a=>{ const n=numsOf(a); return isErr(n)?n:n.reduce((s,x)=>s+x,0); },
  AVERAGE:a=>{ const n=numsOf(a); if(isErr(n))return n; return n.length? n.reduce((s,x)=>s+x,0)/n.length : {e:'#DIV/0!'}; },
  MIN:a=>{ const n=numsOf(a); return isErr(n)?n:(n.length?Math.min(...n):0); },
  MAX:a=>{ const n=numsOf(a); return isErr(n)?n:(n.length?Math.max(...n):0); },
  COUNT:a=>{ const n=numsOf(a); return isErr(n)?n:n.length; },
  COUNTA:a=>a.filter(v=>v!==''&&v!=null).length,
  ABS:a=>{ const n=toNum(a[0]); return isErr(n)?n:Math.abs(n); },
  INT:a=>{ const n=toNum(a[0]); return isErr(n)?n:Math.floor(n); },
  SQRT:a=>{ const n=toNum(a[0]); return isErr(n)?n:(n<0?{e:'#VALUE!'}:Math.sqrt(n)); },
  ROUND:a=>{ const n=toNum(a[0]),d=toNum(a[1]??0); if(isErr(n))return n; if(isErr(d))return d;
    const k=Math.pow(10,d); return Math.sign(n)*Math.round(num15(Math.abs(n)*k))/k+0; },   // 0.5は0から遠い方へ（-2.5→-3）
  ROUNDUP:a=>{ const n=toNum(a[0]),d=toNum(a[1]??0); if(isErr(n))return n; if(isErr(d))return d;
    const k=Math.pow(10,d); return Math.sign(n)*Math.ceil(num15(Math.abs(n)*k))/k+0; },
  ROUNDDOWN:a=>{ const n=toNum(a[0]),d=toNum(a[1]??0); if(isErr(n))return n; if(isErr(d))return d;
    const k=Math.pow(10,d); return Math.sign(n)*Math.floor(num15(Math.abs(n)*k))/k+0; },
  TODAY:()=>{ const d=new Date(); return dateToSerial(d.getFullYear(),d.getMonth()+1,d.getDate()); },
  DATE:a=>{ const y=toNum(a[0]),m=toNum(a[1]),d=toNum(a[2]);
    if(isErr(y))return y; if(isErr(m))return m; if(isErr(d))return d;
    return dateToSerial(y,m,d); },
  IF:null, SUMIF:null, COUNTIF:null // 特殊処理（下のevalNode内）
};

// ==== 日付（Excel互換シリアル値: 1899-12-30起点の日数） ====
const DATE_RE=/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/;
function dateToSerial(y,m,d){ return Math.round(Date.UTC(y,m-1,d)/86400000)+25569; }
function parseDateRaw(s){
  const m=DATE_RE.exec(String(s).trim()); if(!m) return null;
  const y=+m[1],mo=+m[2],d=+m[3];
  if(mo<1||mo>12||d<1||d>31) return null;
  const dt=new Date(Date.UTC(y,mo-1,d));
  if(dt.getUTCFullYear()!==y||dt.getUTCMonth()!==mo-1||dt.getUTCDate()!==d) return null;
  return dateToSerial(y,mo,d);
}
function serialToYMD(s){
  const dt=new Date(Math.round(s-25569)*86400000);
  return dt.getUTCFullYear()+'-'+String(dt.getUTCMonth()+1).padStart(2,'0')+'-'+String(dt.getUTCDate()).padStart(2,'0');
}

// ==== 関数の追加（2026-11-14）: 論理・条件集計・INDEX/MATCH・日付・数値・文字 ====
// FUNCS には「引数を全部値にして渡せばよい」関数、SPECIAL_FUNCS には範囲そのものや遅延評価が要る関数。
function toDate(v){ // 日付引数: シリアル値の数か 'YYYY-MM-DD' の文字 → シリアル値
  if(isErr(v)) return v;
  if(typeof v==='number') return Math.floor(v);
  if(v==null||v==='') return {e:'#VALUE!'};
  const d=parseDateRaw(v); if(d!=null) return d;
  const n=parseFloat(String(v)); return isNaN(n)? {e:'#VALUE!'} : Math.floor(n);
}
function ymdOf(serial){ const dt=new Date(Math.round(serial-25569)*86400000); return {y:dt.getUTCFullYear(),m:dt.getUTCMonth()+1,d:dt.getUTCDate(),w:dt.getUTCDay()}; }
function monthEndSerial(y,m){ return dateToSerial(y,m+1,0); } // 翌月0日＝当月末（Date.UTC が繰り上げを吸収）
function addMonths(serial,n){ const t=ymdOf(serial); const tot=t.y*12+(t.m-1)+n; const y=Math.floor(tot/12), m=tot%12+1;
  const last=ymdOf(monthEndSerial(y,m)).d; return dateToSerial(y,m,Math.min(t.d,last)); }
function strOf(v){ return isErr(v)? v : (v==null? '' : String(v)); }
function numArg(a,i,def){ return toNum(a[i]==null||a[i]===''? (def??0) : a[i]); }
function textFmt(n,fmt){ // TEXT(値, 書式) の最低限: 0 / 0.00 / #,##0 / #,##0.00 / 0% / 0.0% / yyyy-mm-dd / yyyy/m/d / m/d / yyyy年m月d日
  const f=String(fmt);
  if(/[ymd]/i.test(f)){ const t=ymdOf(n); const p2=x=>String(x).padStart(2,'0');
    return f.replace(/yyyy/gi,t.y).replace(/mm/g,p2(t.m)).replace(/dd/g,p2(t.d)).replace(/m/g,t.m).replace(/d/g,t.d); }
  const pct=/%$/.test(f); let x=pct? n*100 : n;
  const dm=/\.(0+)/.exec(f); const dec=dm? dm[1].length : 0;
  let out=Math.abs(x).toFixed(dec);
  if(f.includes(',')) out=out.replace(/^(\d+)/,m=>m.replace(/\B(?=(\d{3})+(?!\d))/g,','));
  return (x<0?'-':'')+out+(pct?'%':'');
}
Object.assign(FUNCS,{
  // 論理
  NOT:a=>{ const n=toNum(a[0]); return isErr(n)?n:(n===0?1:0); },
  TRUE:()=>1, FALSE:()=>0,
  ISBLANK:a=>(a[0]==null||a[0]==='')?1:0,
  ISNUMBER:a=>(typeof a[0]==='number')?1:0,
  ISTEXT:a=>(typeof a[0]==='string'&&a[0]!=='')?1:0,
  ISERROR:a=>isErr(a[0])?1:0,
  // 日付
  YEAR:a=>{ const d=toDate(a[0]); return isErr(d)?d:ymdOf(d).y; },
  MONTH:a=>{ const d=toDate(a[0]); return isErr(d)?d:ymdOf(d).m; },
  DAY:a=>{ const d=toDate(a[0]); return isErr(d)?d:ymdOf(d).d; },
  EOMONTH:a=>{ const d=toDate(a[0]),n=numArg(a,1,0); if(isErr(d))return d; if(isErr(n))return n;
    const t=ymdOf(addMonths(d,Math.trunc(n))); return monthEndSerial(t.y,t.m); },
  EDATE:a=>{ const d=toDate(a[0]),n=numArg(a,1,0); if(isErr(d))return d; if(isErr(n))return n; return addMonths(d,Math.trunc(n)); },
  DAYS:a=>{ const e=toDate(a[0]),s=toDate(a[1]); if(isErr(e))return e; if(isErr(s))return s; return e-s; },
  WEEKDAY:a=>{ const d=toDate(a[0]),t=numArg(a,1,1); if(isErr(d))return d; if(isErr(t))return t;
    const w=ymdOf(d).w; return t===2? (w===0?7:w) : t===3? (w===0?6:w-1) : w+1; },
  NETWORKDAYS:a=>{ const s=toDate(a[0]),e=toDate(a[1]); if(isErr(s))return s; if(isErr(e))return e;
    const lo=Math.min(s,e),hi=Math.max(s,e); let n=0;
    for(let d=lo; d<=hi; d++){ const w=ymdOf(d).w; if(w!==0&&w!==6) n++; }
    return s<=e? n : -n; },
  // 数値
  MOD:a=>{ const x=toNum(a[0]),y=toNum(a[1]); if(isErr(x))return x; if(isErr(y))return y; if(y===0)return {e:'#DIV/0!'}; return x-y*Math.floor(x/y); },
  POWER:a=>{ const x=toNum(a[0]),y=toNum(a[1]); if(isErr(x))return x; if(isErr(y))return y; return Math.pow(x,y); },
  PRODUCT:a=>{ const n=numsOf(a); return isErr(n)?n:n.reduce((s,x)=>s*x,1); },
  CEILING:a=>{ const x=toNum(a[0]),g=numArg(a,1,1); if(isErr(x))return x; if(isErr(g))return g; if(g===0)return 0; return Math.ceil(x/g-1e-12)*g; },
  FLOOR:a=>{ const x=toNum(a[0]),g=numArg(a,1,1); if(isErr(x))return x; if(isErr(g))return g; if(g===0)return {e:'#DIV/0!'}; return Math.floor(x/g+1e-12)*g; },
  // 文字
  LEN:a=>{ const s=strOf(a[0]); return isErr(s)?s:[...s].length; },
  LEFT:a=>{ const s=strOf(a[0]),n=numArg(a,1,1); if(isErr(s))return s; if(isErr(n))return n; return [...s].slice(0,Math.max(0,n)).join(''); },
  RIGHT:a=>{ const s=strOf(a[0]),n=numArg(a,1,1); if(isErr(s))return s; if(isErr(n))return n; const c=[...s]; return n<=0? '' : c.slice(-n).join(''); },
  MID:a=>{ const s=strOf(a[0]),st=toNum(a[1]),n=toNum(a[2]); if(isErr(s))return s; if(isErr(st))return st; if(isErr(n))return n;
    if(st<1||n<0) return {e:'#VALUE!'}; return [...s].slice(st-1,st-1+n).join(''); },
  UPPER:a=>{ const s=strOf(a[0]); return isErr(s)?s:s.toUpperCase(); },
  LOWER:a=>{ const s=strOf(a[0]); return isErr(s)?s:s.toLowerCase(); },
  TRIM:a=>{ const s=strOf(a[0]); return isErr(s)?s:s.replace(/\s+/g,' ').trim(); },
  CONCATENATE:a=>{ let out=''; for(const v of a){ if(isErr(v))return v; out+=displayVal(v); } return out; },
  CONCAT:a=>{ let out=''; for(const v of a){ if(isErr(v))return v; out+=displayVal(v); } return out; },
  VALUE:a=>{ if(a[0]==null||a[0]==='') return 0; const d=parseDateRaw(a[0]); if(d!=null) return d; return toNum(a[0]); },
  TEXT:a=>{ const v=a[0]; if(isErr(v))return v; if(a[1]==null||a[1]==='') return displayVal(v);
    if(typeof v!=='number'){ const d=parseDateRaw(v); if(d==null) return displayVal(v); return textFmt(d,a[1]); }
    return textFmt(v,a[1]); },
});
// 範囲をそのまま受ける・引数を遅延評価する関数
let rvFor=null, rvMap=null;             // 範囲の値の控え。vals を作り直すたびに捨てる
function rangeVals(p){ if(rvFor!==vals){ rvFor=vals; rvMap=new Map(); } const r=p.rng, k=p.si+'!'+r[0]+':'+r[r.length-1]; let v=rvMap.get(k); if(!v){ v=r.map(a=>cellValue(a,p.si)); rvMap.set(k,v); } return v; }
function rangeArg(nd,si){ const v=evalNode(nd,si); if(!v||!v.rng) return {e:'#VALUE!'}; return v; }
function rangeGrid(nd){ // 範囲ノード → 行数・列数・左上（INDEX 用）
  if(!nd||nd.n!=='range') return null;
  const A=parseAddr(nd.a),B=parseAddr(nd.b);
  return {r1:Math.min(A.r,B.r),c1:Math.min(A.c,B.c),rows:Math.abs(A.r-B.r)+1,cols:Math.abs(A.c-B.c)+1};
}
function critsMatch(pairs,i){ // [{rng,si,crit}] の全部に i 番目が合うか
  for(const p of pairs){ const v=(p.vs||(p.vs=rangeVals(p)))[i]; if(isErr(v)) return v; if(!matchCrit(v,p.crit)) return false; }
  return true;
}
function readCritPairs(nd,si,from){ // (範囲, 条件)* を読む
  const pairs=[];
  for(let k=from;k<nd.args.length;k+=2){
    const rv=rangeArg(nd.args[k],si); if(isErr(rv)) return rv;
    const crit=evalScalar(nd.args[k+1]??{n:'str',v:''},si); if(isErr(crit)) return crit;
    pairs.push({rng:rv.rng,si:rv.si,crit});
  }
  return pairs;
}
const SPECIAL_FUNCS={
  IFERROR:(nd,si)=>{ const v=evalScalar(nd.args[0]??{n:'num',v:0},si); return isErr(v)? evalScalar(nd.args[1]??{n:'str',v:''},si) : v; },
  IFS:(nd,si)=>{ for(let k=0;k+1<nd.args.length;k+=2){ const c=toNum(evalScalar(nd.args[k],si)); if(isErr(c))return c; if(c!==0) return evalScalar(nd.args[k+1],si); } return {e:'#N/A'}; },
  AND:(nd,si)=>{ let any=false; for(const a of nd.args){ for(const v of flatten(a,si)){ if(isErr(v))return v; if(v==null||v==='')continue; const n=toNum(v); if(isErr(n))continue; any=true; if(n===0) return 0; } } return any?1:{e:'#VALUE!'}; },
  OR:(nd,si)=>{ let any=false; for(const a of nd.args){ for(const v of flatten(a,si)){ if(isErr(v))return v; if(v==null||v==='')continue; const n=toNum(v); if(isErr(n))continue; any=true; if(n!==0) return 1; } } return any?0:{e:'#VALUE!'}; },
  SUMIFS:(nd,si)=>{ const sv=rangeArg(nd.args[0],si); if(isErr(sv))return sv; const pairs=readCritPairs(nd,si,1); if(isErr(pairs))return pairs;
    let acc=0; for(let i=0;i<sv.rng.length;i++){ const m=critsMatch(pairs,i); if(isErr(m))return m; if(m){ const x=cellValue(sv.rng[i],sv.si); if(typeof x==='number') acc+=x; } } return acc; },
  COUNTIFS:(nd,si)=>{ const pairs=readCritPairs(nd,si,0); if(isErr(pairs))return pairs; if(!pairs.length) return {e:'#VALUE!'};
    let n=0; for(let i=0;i<pairs[0].rng.length;i++){ const m=critsMatch(pairs,i); if(isErr(m))return m; if(m) n++; } return n; },
  AVERAGEIF:(nd,si)=>{ const rv=rangeArg(nd.args[0],si); if(isErr(rv))return rv; const crit=evalScalar(nd.args[1],si); if(isErr(crit))return crit;
    let av=rv; if(nd.args[2]){ av=rangeArg(nd.args[2],si); if(isErr(av))return av; }
    let acc=0,n=0; for(let i=0;i<rv.rng.length;i++){ const v=cellValue(rv.rng[i],rv.si); if(isErr(v))return v;
      if(matchCrit(v,crit)){ const x=cellValue(av.rng[i]??rv.rng[i],av.si); if(typeof x==='number'){ acc+=x; n++; } } }
    return n? acc/n : {e:'#DIV/0!'}; },
  INDEX:(nd,si)=>{ const rg=nd.args[0]; const g=rangeGrid(rg); if(!g) return {e:'#VALUE!'}; const rsi=resolveSheet(rg,si); if(rsi<0) return {e:'#REF!'};
    let r=toNum(evalScalar(nd.args[1]??{n:'num',v:1},si)); if(isErr(r))return r;
    let c=nd.args[2]!=null? toNum(evalScalar(nd.args[2],si)) : null; if(isErr(c))return c;
    if(c==null){ if(g.rows===1){ c=r; r=1; } else c=1; }        // 1行の範囲なら2番目の引数は列番号
    if(r<1||r>g.rows||c<1||c>g.cols) return {e:'#REF!'};
    return cellValue(addrOf(g.r1+r-1,g.c1+c-1),rsi); },
  MATCH:(nd,si)=>{ const key=evalScalar(nd.args[0],si); if(isErr(key))return key; const rv=rangeArg(nd.args[1],si); if(isErr(rv))return rv;
    const t=nd.args[2]!=null? toNum(evalScalar(nd.args[2],si)) : 1; if(isErr(t))return t;
    const ks=(typeof key==='string')? key.toLowerCase() : key; let best=-1;
    for(let i=0;i<rv.rng.length;i++){ const v=cellValue(rv.rng[i],rv.si); if(isErr(v)||v==null||v==='') continue;
      const vs=(typeof v==='string')? v.toLowerCase() : v;
      if(typeof vs!==typeof ks) continue;
      if(vs===ks) return i+1;
      if(t>0&&vs<ks) best=i; else if(t<0&&vs>ks) best=i; }
    return (t!==0&&best>=0)? best+1 : {e:'#N/A'}; },
  SUMPRODUCT:(nd,si)=>{ const rs=[]; for(const a of nd.args){ const v=rangeArg(a,si); if(isErr(v))return v; rs.push(v); }
    if(!rs.length) return 0; const n=rs[0].rng.length; if(rs.some(r=>r.rng.length!==n)) return {e:'#VALUE!'};
    let acc=0; for(let i=0;i<n;i++){ let p=1; for(const r of rs){ const x=cellValue(r.rng[i],r.si); if(isErr(x))return x; p*=(typeof x==='number')? x : 0; } acc+=p; } return acc; },
  RANK:(nd,si)=>{ const v=toNum(evalScalar(nd.args[0],si)); if(isErr(v))return v; const rv=rangeArg(nd.args[1],si); if(isErr(rv))return rv;
    const asc=nd.args[2]!=null? toNum(evalScalar(nd.args[2],si))!==0 : false;
    let n=0,found=false; for(const a of rv.rng){ const x=cellValue(a,rv.si); if(typeof x!=='number') continue; if(x===v) found=true; if(asc? x<v : x>v) n++; }
    return found? n+1 : {e:'#N/A'}; },
};

// ==== 関数の追加（2027-01-02）: XLOOKUP・お金・統計・文字・絞り込み対応の集計 ====
function nums2(a,need){ const n=numsOf(a); return isErr(n)? n : n.length<(need||1)? {e:'#DIV/0!'} : n; }
function statVar(a,pop){ const n=nums2(a,pop?1:2); if(isErr(n))return n; const m=n.reduce((s,x)=>s+x,0)/n.length;
  return n.reduce((s,x)=>s+(x-m)*(x-m),0)/(pop?n.length:n.length-1); }
function sqrtOf(v){ return isErr(v)? v : Math.sqrt(v); }
function quantile(n,q){ const s=n.slice().sort((a,b)=>a-b), i=(s.length-1)*q, k=Math.floor(i); return k+1<s.length? s[k]+(s[k+1]-s[k])*(i-k) : s[k]; }
function moneyArgs(a,n){ const o=[]; for(let i=0;i<n;i++){ const v=numArg(a,i,0); if(isErr(v))return v; o.push(v); } return o; }
function annuity(rate,n,type){ return rate===0? n : (1+rate*type)*(Math.pow(1+rate,n)-1)/rate; }
function pmtOf(rate,n,pv,fv,type){ return n===0? {e:'#NUM!'} : -(pv*Math.pow(1+rate,n)+fv)/annuity(rate,n,type); }
function fvOf(rate,n,pmt,pv,type){ return -(pv*Math.pow(1+rate,n)+pmt*annuity(rate,n,type)); }
function ipmtOf(rate,per,n,pv,fv,type){ if(per<1||per>n) return {e:'#NUM!'}; const p=pmtOf(rate,n,pv,fv,type); if(isErr(p))return p;
  if(type&&per===1) return 0; const v=fvOf(rate,per-1,p,pv,type)*rate; return type? v/(1+rate) : v; }
function solveRate(f,guess){ // 符号が変わる所を近い順に探して二分法で詰める
  let prev=null; const xs=[guess]; for(let i=1;i<=400;i++){ const d=i*0.01*(1+i/40); xs.push(guess+d); if(guess-d>-0.9999) xs.push(guess-d); }
  xs.push(-0.9999); xs.sort((a,b)=>a-b); let best=null;
  for(const x of xs){ const y=f(x); if(!isFinite(y)){ prev=null; continue; } if(y===0) return x;
    if(prev&&prev.y*y<0){ const d=Math.min(Math.abs(prev.x-guess),Math.abs(x-guess)); if(!best||d<best.d) best={a:prev.x,b:x,ya:prev.y,d}; } prev={x,y}; }
  if(!best) return {e:'#NUM!'}; let {a,b,ya}=best;
  for(let i=0;i<200;i++){ const m=(a+b)/2,y=f(m); if(y===0||b-a<1e-15) return m; if(ya*y<0) b=m; else { a=m; ya=y; } } return (a+b)/2; }
Object.assign(FUNCS,{
  MEDIAN:a=>{ const n=nums2(a); return isErr(n)?n:quantile(n,0.5); },
  STDEV:a=>sqrtOf(statVar(a,false)), STDEVP:a=>sqrtOf(statVar(a,true)),
  VAR:a=>statVar(a,false), VARP:a=>statVar(a,true),
  COUNTBLANK:a=>a.filter(v=>v===''||v==null).length,
  TRUNC:a=>FUNCS.ROUNDDOWN([a[0],a[1]??0]),
  MROUND:a=>{ const x=toNum(a[0]),g=toNum(a[1]); if(isErr(x))return x; if(isErr(g))return g; if(g===0)return 0; return x*g<0? {e:'#NUM!'} : Math.sign(x)*Math.round(num15(x/g))*Math.abs(g)+0; },
  EXP:a=>{ const n=toNum(a[0]); return isErr(n)?n:Math.exp(n); },
  LN:a=>{ const n=toNum(a[0]); return isErr(n)?n:n<=0?{e:'#NUM!'}:Math.log(n); },
  LOG:a=>{ const n=toNum(a[0]),b=numArg(a,1,10); if(isErr(n))return n; if(isErr(b))return b; return n<=0||b<=0||b===1? {e:'#NUM!'} : num15(Math.log(n)/Math.log(b)); },
  SIGN:a=>{ const n=toNum(a[0]); return isErr(n)?n:Math.sign(n); },
  PI:()=>Math.PI,
  ISNA:a=>isErr(a[0])&&a[0].e==='#N/A'?1:0,
  ISERR:a=>isErr(a[0])&&a[0].e!=='#N/A'?1:0,
  NA:()=>({e:'#N/A'}),
  SUBSTITUTE:a=>{ for(const v of a) if(isErr(v))return v; const s=displayVal(a[0]),o=displayVal(a[1]),w=displayVal(a[2]); if(o==='')return s;
    const k=a[3]==null||a[3]===''? 0 : toNum(a[3]); if(isErr(k))return k; if(!k) return s.split(o).join(w);
    let i=-o.length; for(let n=0;n<k;n++){ i=s.indexOf(o,i+o.length); if(i<0)return s; } return s.slice(0,i)+w+s.slice(i+o.length); },
  REPLACE:a=>{ const s=strOf(a[0]),st=toNum(a[1]),n=toNum(a[2]); if(isErr(s))return s; if(isErr(st))return st; if(isErr(n))return n; if(st<1||n<0)return {e:'#VALUE!'};
    const c=[...s]; return c.slice(0,st-1).join('')+displayVal(a[3])+c.slice(st-1+n).join(''); },
  FIND:a=>{ const k=strOf(a[0]),s=strOf(a[1]),st=numArg(a,2,1); if(isErr(k))return k; if(isErr(s))return s; if(isErr(st))return st;
    const i=s.indexOf(k,st-1); return st<1||i<0? {e:'#VALUE!'} : i+1; },
  SEARCH:a=>{ const k=strOf(a[0]),s=strOf(a[1]),st=numArg(a,2,1); if(isErr(k))return k; if(isErr(s))return s; if(isErr(st))return st; if(st<1)return {e:'#VALUE!'};
    for(let i=st-1;i<=s.length;i++) if(/[*?~]/.test(k)? wildRe(k+'*').test(s.slice(i)) : s.slice(i,i+k.length).toLowerCase()===k.toLowerCase()) return i+1; return {e:'#VALUE!'}; },
  REPT:a=>{ const s=strOf(a[0]),n=toNum(a[1]); if(isErr(s))return s; if(isErr(n))return n; return n<0||n*s.length>32767? {e:'#VALUE!'} : s.repeat(Math.trunc(n)); },
  // お金（支払いはマイナス、受け取りはプラス。Excelと同じ）
  PMT:a=>{ const m=moneyArgs(a,5); return isErr(m)?m:pmtOf(m[0],m[1],m[2],m[3],m[4]?1:0); },
  FV:a=>{ const m=moneyArgs(a,5); return isErr(m)?m:fvOf(m[0],m[1],m[2],m[3],m[4]?1:0)+0; },
  PV:a=>{ const m=moneyArgs(a,5); return isErr(m)?m:-(m[3]+m[2]*annuity(m[0],m[1],m[4]?1:0))/Math.pow(1+m[0],m[1])+0; },
  IPMT:a=>{ const m=moneyArgs(a,6); return isErr(m)?m:ipmtOf(m[0],m[1],m[2],m[3],m[4],m[5]?1:0)+0; },
  PPMT:a=>{ const m=moneyArgs(a,6); if(isErr(m))return m; const i=ipmtOf(m[0],m[1],m[2],m[3],m[4],m[5]?1:0); return isErr(i)?i:pmtOf(m[0],m[2],m[3],m[4],m[5]?1:0)-i; },
  NPER:a=>{ const m=moneyArgs(a,5); if(isErr(m))return m; const [r,p,pv,fv]=m,t=m[4]?1:0; if(r===0) return p===0? {e:'#NUM!'} : -(pv+fv)/p;
    const k=p*(1+r*t)/r, q=(k-fv)/(pv+k); return q>0? Math.log(q)/Math.log(1+r) : {e:'#NUM!'}; },
  RATE:a=>{ const m=moneyArgs(a,5),g=numArg(a,5,0.1); if(isErr(m))return m; if(isErr(g))return g; const t=m[4]?1:0;
    return solveRate(r=>m[2]*Math.pow(1+r,m[0])+m[1]*annuity(Math.abs(r)<1e-12?0:r,m[0],t)+m[3],g); },
  NPV:a=>{ const r=toNum(a[0]); if(isErr(r))return r; const n=numsOf(a.slice(1)); if(isErr(n))return n; return r===-1? {e:'#DIV/0!'} : n.reduce((s,x,i)=>s+x/Math.pow(1+r,i+1),0); },
});
FUNCS['STDEV.S']=FUNCS.STDEV; FUNCS['STDEV.P']=FUNCS.STDEVP; FUNCS['VAR.S']=FUNCS.VAR; FUNCS['VAR.P']=FUNCS.VARP;
function nthOf(nd,si,desc){ const k=toNum(evalScalar(nd.args[1]??{n:'num',v:1},si)); if(isErr(k))return k; const n=numsOf(flatten(nd.args[0],si)); if(isErr(n))return n;
  n.sort((a,b)=>desc? b-a : a-b); const i=Math.ceil(k)-1; return i<0||i>=n.length? {e:'#NUM!'} : n[i]; }
function pctOf(nd,si,div){ const q=toNum(evalScalar(nd.args[1]??{n:'num',v:0},si)); if(isErr(q))return q; const n=numsOf(flatten(nd.args[0],si)); if(isErr(n))return n;
  return !n.length||q<0||q>div? {e:'#NUM!'} : quantile(n,(div===4?Math.trunc(q):q)/div); }
function ifsList(nd,si){ const tv=rangeArg(nd.args[0],si); if(isErr(tv))return tv; const pairs=readCritPairs(nd,si,1); if(isErr(pairs))return pairs; const out=[];
  if(pairs.some(p=>p.rng.length!==tv.rng.length)) return {e:'#VALUE!'};
  for(let i=0;i<tv.rng.length;i++){ const m=critsMatch(pairs,i); if(isErr(m))return m; if(m){ const x=cellValue(tv.rng[i],tv.si); if(isErr(x))return x; if(typeof x==='number') out.push(x); } } return out; }
function rowFilteredOut(si,r){ // そのシートの絞り込みで隠れている行か（計算の途中でも使えるよう、値は cellValue から取る）
  const f=doc.sheets[si].filter; if(!f||!f.sel||r<=f.r||r>f.r2) return false;
  for(const k in f.sel){ const a=addrOf(r,+k); cellValue(a,si); if(f.sel[k]&&f.sel[k].indexOf(displayOfIn(si,a))<0) return true; } return false; }
const SUBTOTAL_FN={1:'AVERAGE',2:'COUNT',3:'COUNTA',4:'MAX',5:'MIN',6:'PRODUCT',7:'STDEV',8:'STDEVP',9:'SUM',10:'VAR',11:'VARP'};
Object.assign(SPECIAL_FUNCS,{
  IFNA:(nd,si)=>{ const v=evalScalar(nd.args[0]??{n:'num',v:0},si); return isErr(v)&&v.e==='#N/A'? evalScalar(nd.args[1]??{n:'str',v:''},si) : v; },
  CHOOSE:(nd,si)=>{ const k=toNum(evalScalar(nd.args[0],si)); if(isErr(k))return k; const a=nd.args[Math.trunc(k)]; return k<1||!a? {e:'#VALUE!'} : evalScalar(a,si); },
  SWITCH:(nd,si)=>{ const v=evalScalar(nd.args[0],si); if(isErr(v))return v; const lc=x=>typeof x==='string'? x.toLowerCase() : x; let i=1;
    for(;i+1<nd.args.length;i+=2){ const k=evalScalar(nd.args[i],si); if(isErr(k))return k; if(lc(k)===lc(v)) return evalScalar(nd.args[i+1],si); } return i<nd.args.length? evalScalar(nd.args[i],si) : {e:'#N/A'}; },
  ROW:nd=>{ const a=nd.args[0]; return a&&(a.v||a.a)? parseAddr(a.v||a.a).r+1 : {e:'#VALUE!'}; },
  COLUMN:nd=>{ const a=nd.args[0]; return a&&(a.v||a.a)? parseAddr(a.v||a.a).c+1 : {e:'#VALUE!'}; },
  ROWS:nd=>{ const g=rangeGrid(nd.args[0]); return g? g.rows : 1; },
  COLUMNS:nd=>{ const g=rangeGrid(nd.args[0]); return g? g.cols : 1; },
  LARGE:(nd,si)=>nthOf(nd,si,true), SMALL:(nd,si)=>nthOf(nd,si,false),
  PERCENTILE:(nd,si)=>pctOf(nd,si,1), QUARTILE:(nd,si)=>pctOf(nd,si,4),
  MAXIFS:(nd,si)=>{ const n=ifsList(nd,si); return isErr(n)?n:n.length? Math.max(...n):0; },
  MINIFS:(nd,si)=>{ const n=ifsList(nd,si); return isErr(n)?n:n.length? Math.min(...n):0; },
  AVERAGEIFS:(nd,si)=>{ const n=ifsList(nd,si); return isErr(n)?n:n.length? n.reduce((s,x)=>s+x,0)/n.length:{e:'#DIV/0!'}; },
  TEXTJOIN:(nd,si)=>{ const d=evalScalar(nd.args[0]??{n:'str',v:''},si); if(isErr(d))return d; const skip=toNum(evalScalar(nd.args[1]??{n:'num',v:1},si)); if(isErr(skip))return skip;
    const out=[]; for(const a of nd.args.slice(2)) for(const v of flatten(a,si)){ if(isErr(v))return v; const t=displayVal(v); if(t!==''||!skip) out.push(t); } return out.join(displayVal(d)); },
  IRR:(nd,si)=>{ const n=numsOf(flatten(nd.args[0]??{n:'num',v:0},si)); if(isErr(n))return n; const g=nd.args[1]? toNum(evalScalar(nd.args[1],si)) : 0.1; if(isErr(g))return g;
    if(!n.some(x=>x>0)||!n.some(x=>x<0)) return {e:'#NUM!'}; return solveRate(r=>n.reduce((s,x,i)=>s+x/Math.pow(1+r,i),0),g); },
  XLOOKUP:(nd,si)=>{ // XLOOKUP(キー, 探す範囲, 返す範囲, [無い時], [一致 0/-1/1/2], [順 1/-1])
    const key=evalScalar(nd.args[0],si); if(isErr(key))return key; const lk=rangeArg(nd.args[1],si),rt=rangeArg(nd.args[2],si); if(isErr(lk))return lk; if(isErr(rt))return rt;
    if(lk.rng.length!==rt.rng.length) return {e:'#VALUE!'};
    const opt=(i,d)=>nd.args[i]&&nd.args[i].n!=='blank'? toNum(evalScalar(nd.args[i],si)) : d, mode=opt(4,0), dir=opt(5,1); if(isErr(mode))return mode; if(isErr(dir))return dir;
    const lc=x=>typeof x==='string'? x.toLowerCase() : x, k=lc(key), N=lk.rng.length; let best=-1,bv=null;
    for(let j=0;j<N;j++){ const i=dir<0? N-1-j : j, v=lc(cellValue(lk.rng[i],lk.si)); if(isErr(v)||typeof v!==typeof k) continue;
      if(mode===2&&typeof k==='string'? wildRe(k).test(v) : v===k) return cellValue(rt.rng[i],rt.si);
      if((mode===-1&&v!==''&&v<k&&(best<0||v>bv))||(mode===1&&v>k&&(best<0||v<bv))){ best=i; bv=v; } }
    if(best>=0) return cellValue(rt.rng[best],rt.si);
    return nd.args[3]&&nd.args[3].n!=='blank'? evalScalar(nd.args[3],si) : {e:'#N/A'}; },
  SUBTOTAL:(nd,si)=>{ // 絞り込みで隠れた行と、範囲の中にある別の SUBTOTAL は数えない
    const k=toNum(evalScalar(nd.args[0],si)); if(isErr(k))return k; const fn=SUBTOTAL_FN[k>100? k-100 : k]; if(!fn) return {e:'#VALUE!'}; const vs=[], hid={};
    for(const a of nd.args.slice(1)){ const rv=a.n==='ref'? (x=>x<0? {e:'#REF!'} : {rng:[a.v.replace(/\$/g,'')],si:x})(resolveSheet(a,si)) : rangeArg(a,si); if(isErr(rv))return rv;
      for(const ad of rv.rng){ const r=parseAddr(ad).r, key=rv.si+':'+r; if(!(key in hid)) hid[key]=rowFilteredOut(rv.si,r); if(hid[key]) continue;
        const c=doc.sheets[rv.si].cells[ad]; if(c&&/^=\s*SUBTOTAL\(/i.test(c.v||'')) continue; vs.push(cellValue(ad,rv.si)); } }
    return FUNCS[fn](vs); },
});
SPECIAL_FUNCS['RANK.EQ']=SPECIAL_FUNCS.RANK; SPECIAL_FUNCS['PERCENTILE.INC']=SPECIAL_FUNCS.PERCENTILE; SPECIAL_FUNCS['QUARTILE.INC']=SPECIAL_FUNCS.QUARTILE;
function usesSubtotal(){ return doc.sheets.some(s=>{ for(const a in s.cells) if(/SUBTOTAL\(/i.test(s.cells[a].v||'')) return true; return false; }); }

let busy=null; // 循環参照検出
function cellValue(a,si){
  const ad=a.replace(/\$/g,'');
  const key=si+'!'+ad;
  if(key in vals) return vals[key];
  if(busy.has(key)){ vals[key]={e:'#CYCLE!'}; return vals[key]; }
  busy.add(key);
  let v='';
  const cl=doc.sheets[si].cells[ad];
  const raw=cl? (cl.v??'') : '';
  if(raw===''&&doc.sheets[si].merges){ const m=spreadCell(doc.sheets[si],ad); if(m) v=spreadValue(doc.sheets[si],si,m); }
  if(raw!==''){
    if(raw[0]==='='){
      try{
        let ast=astCache.get(raw);
        if(!ast){ ast=parseFormula(raw.slice(1)); astCache.set(raw,ast); }
        v=evalNode(ast,si);
      }catch(ex){ v=ex&&ex.e? {e:ex.e} : {e:'#NAME?'}; }
    }else{
      const ds=parseDateRaw(raw);
      if(ds!=null) v=ds;
      else{
        const t=/[０-９]/.test(raw)&&/^[０-９0-9，,．.－−\-￥¥％%\s]+$/.test(raw)? raw.normalize('NFKC').replace(/−/g,'-').trim() : raw.trim();   // 全角で打った数字も数
        if(/^-?¥[\d,]+(\.\d+)?$/.test(t)||/^¥-?[\d,]+(\.\d+)?$/.test(t)){
          v=parseFloat(t.replace(/[¥,]/g,''));           // Excel表示値の「¥1,234」貼り付け
        }else if(/^-?[\d,]+(\.\d+)?%$/.test(t)){
          v=parseFloat(t.replace(/[,%]/g,''))/100;       // 「50%」→0.5
        }else{
          const u=t===raw.trim()? raw : t, n=parseFloat(u.replace(/,/g,''));
          v=(String(n)===u.replace(/,/g,'')||/^-?[0-9,]*\.?[0-9]+$/.test(u))&&!isNaN(n)? n : raw;
        }
      }
    }
  }
  busy.delete(key);
  vals[key]=v; return v;
}
function resolveSheet(nd,si){ // 参照ノードのシート決定（プレフィックス無し=自シート）
  if(!nd.s) return si;
  const k=sheetIdx(nd.s);
  return k;
}
function evalNode(nd,si){
  switch(nd.n){
    case 'num': return nd.v;
    case 'str': return nd.v;
    case 'blank': return '';
    case 'ref': { const k=resolveSheet(nd,si); return k<0? {e:'#REF!'} : cellValue(nd.v,k); }
    case 'range': { const k=resolveSheet(nd,si); return k<0? {e:'#REF!'} : {rng:nd.rs||(nd.rs=rangeAddrs(nd.a,nd.b)),si:k}; }
    case 'neg': { const v=toNum(evalScalar(nd.a,si)); return isErr(v)?v:-v; }
    case 'pct': { const v=toNum(evalScalar(nd.a,si)); return isErr(v)?v:v/100; }
    case 'bin': return evalBin(nd,si);
    case 'call': return evalCall(nd,si);
  }
  return {e:'#NAME?'};
}
function evalScalar(nd,si){ const v=evalNode(nd,si); return (v&&v.rng)? {e:'#VALUE!'} : v; }
function flatten(nd,si){ // 引数→値の配列（範囲は展開）
  const v=evalNode(nd,si);
  if(v&&v.rng) return v.rng.map(x=>cellValue(x,v.si));
  return [v];
}
function evalBin(nd,si){
  const op=nd.op;
  const a=evalScalar(nd.a,si), b=evalScalar(nd.b,si);
  if(op==='&'){ if(isErr(a))return a; if(isErr(b))return b;
    return displayVal(a)+displayVal(b); }
  if(['=','<>','<','>','<=','>='].includes(op)){
    if(isErr(a))return a; if(isErr(b))return b;
    let r;
    if(typeof a==='number'&&typeof b==='number'){ const p=num15(a),q=num15(b); r={'=':p===q,'<>':p!==q,'<':p<q,'>':p>q,'<=':p<=q,'>=':p>=q}[op]; }
    else { const as=String(a??'').toLowerCase(),bs=String(b??'').toLowerCase(); r={'=':as===bs,'<>':as!==bs,'<':as<bs,'>':as>bs,'<=':as<=bs,'>=':as>=bs}[op]; }
    return r?1:0;
  }
  const x=toNum(a),y=toNum(b);
  if(isErr(x))return x; if(isErr(y))return y;
  if(op==='+')return x+y; if(op==='-')return x-y; if(op==='*')return x*y;
  if(op==='/')return y===0? {e:'#DIV/0!'} : x/y;
  if(op==='^')return Math.pow(x,y);
  return {e:'#NAME?'};
}

function evalCall(nd,si){
  const f=nd.f;
  if(f==='VLOOKUP'||f==='HLOOKUP'){
    // VLOOKUP(キー, 範囲, 何列目, [近似]) 近似省略時=TRUE（Excel互換・昇順前提）。0/FALSEで完全一致
    const key=evalScalar(nd.args[0],si); if(isErr(key))return key;
    const rg=nd.args[1]; if(!rg||rg.n!=='range') return {e:'#VALUE!'};
    const rsi=resolveSheet(rg,si); if(rsi<0) return {e:'#REF!'};
    const A=parseAddr(rg.a),B=parseAddr(rg.b);
    const r1=Math.min(A.r,B.r),r2=Math.max(A.r,B.r),c1=Math.min(A.c,B.c),c2=Math.max(A.c,B.c);
    const idx=toNum(evalScalar(nd.args[2]??{n:'num',v:1},si)); if(isErr(idx))return idx;
    let approx=true;
    if(nd.args[3]!=null){ const t=evalScalar(nd.args[3],si); if(isErr(t))return t; approx=toNum(t)!==0; }
    const vert=(f==='VLOOKUP');
    if(idx<1||idx>(vert? c2-c1+1 : r2-r1+1)) return {e:'#VALUE!'};
    const n=vert? r2-r1 : c2-c1;
    const keyAt=i=>cellValue(addrOf(vert? r1+i : r1, vert? c1 : c1+i),rsi);
    const valAt=i=>cellValue(addrOf(vert? r1+i : r1+idx-1, vert? c1+idx-1 : c1+i),rsi);
    const ks=(typeof key==='string')? key.toLowerCase() : key;
    let best=-1;
    for(let i=0;i<=n;i++){
      const kv=keyAt(i); if(isErr(kv)) continue;
      if(typeof kv==='string'&&typeof key==='string'){
        if(kv.toLowerCase()===ks) return valAt(i);
        if(approx&&kv.toLowerCase()<=ks) best=i;
      }else if(typeof kv==='number'&&typeof key==='number'){
        if(kv===key) return valAt(i);
        if(approx&&kv<=key) best=i;
      }
    }
    return (approx&&best>=0)? valAt(best) : {e:'#N/A'};
  }
  if(f==='IF'){
    const c=toNum(evalScalar(nd.args[0],si)); if(isErr(c))return c;
    const pick=nd.args[c!==0?1:2]; return !pick||pick.n==='blank'? 0 : evalScalar(pick,si);
  }
  if(f==='SUMIF'||f==='COUNTIF'){
    const rv=evalNode(nd.args[0],si); if(!rv||!rv.rng) return {e:'#VALUE!'};
    const crit=evalScalar(nd.args[1],si); if(isErr(crit))return crit;
    let sumRng=rv.rng, sumSi=rv.si;
    if(f==='SUMIF'&&nd.args[2]){ const sv=evalNode(nd.args[2],si); if(!sv||!sv.rng)return {e:'#VALUE!'};
      sumRng=sv.rng; sumSi=sv.si; }
    let acc=0,cnt=0;
    for(let i=0;i<rv.rng.length;i++){
      const v=cellValue(rv.rng[i],rv.si);
      if(isErr(v))return v;
      if(matchCrit(v,crit)){ cnt++;
        if(f==='SUMIF'){ const s=cellValue(sumRng[i]??rv.rng[i],sumSi); if(typeof s==='number') acc+=s; } }
    }
    return f==='SUMIF'? acc : cnt;
  }
  const sp=SPECIAL_FUNCS[f];           // 範囲や遅延評価が要る関数（2026-11-14 追加分）
  if(sp) return sp(nd,si);
  const fn=FUNCS[f];
  if(!fn) return {e:'#NAME?'};
  const args=[];
  for(const a of nd.args) args.push(...flatten(a,si));
  return fn(args);
}
function recalc(){ vals={}; busy=new Set();
  for(let si=0;si<doc.sheets.length;si++){
    const cs=doc.sheets[si].cells;
    for(const a in cs) if(cs[a].v!=null) cellValue(a,si);
    const mm=mergeMap(doc.sheets[si]); if(mm) for(const a of mm.keys()) cellValue(a,si);
  }
}

// ==== 表示 ====
function displayVal(v){
  if(v==null||v==='') return '';
  if(isErr(v)) return v.e;
  return String(v);
}
function fmtNum(n,fmt){
  const sep=x=>{ const p=x.toFixed(Math.abs(x)>=1||x===0? (Number.isInteger(x)?0:2) :4).split('.');
    p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,','); return p.join('.'); };
  if(fmt==='yen') return (n<0?'-¥':'¥')+Math.abs(n).toLocaleString('ja-JP',{maximumFractionDigits:0});
  if(fmt==='pct') return (n*100).toLocaleString('ja-JP',{maximumFractionDigits:1})+'%';
  if(fmt==='dec2') return n.toLocaleString('ja-JP',{minimumFractionDigits:2,maximumFractionDigits:2});
  if(fmt==='raw') return String(n);
  if(fmt==='int') return n.toLocaleString('ja-JP',{maximumFractionDigits:0});
  if(fmt==='num') return n.toLocaleString('ja-JP',{maximumFractionDigits:2});
  if(fmt==='date') return serialToYMD(n);
  return sep(num15(n));   // 52800.00000000001 を 52,800.00 と見せない
}
function displayOf(a){
  const v=V(a);
  if(v==null||v==='') return '';
  if(isErr(v)) return v.e;
  if(typeof v==='number'){ const c=fmtCell(sheet(),a);
    let fmt=c&&c.fmt;
    if(!fmt&&c&&c.v&&c.v[0]!=='='){          // 書式未指定でも入力の見た目を引き継ぐ
      if(DATE_RE.test(c.v)) fmt='date';
      else if(c.v.indexOf('¥')>=0) fmt='yen';
      else if(/%\s*$/.test(c.v)) fmt='pct';
    }
    return fmtNum(v,fmt); }
  return String(v);
}

// ==== セルの結合 ====
//   sheet.merges=[{r1,c1,r2,c2}]。値は左上だけが持つ。計算では、文字と日付は結合した全部のセルに入っているものとして扱う
//   （「営業部」を3行で結合した表でも SUMIF や絞り込みが3行とも拾える）。数は左上だけ＝合計で二重に足さない。
//   sheet.mergeBlank=1 なら、Excelと同じく左上以外は空として計算する。merges は書き換えず、毎回新しい配列にする（控えの目印）
const mergeMaps=new WeakMap();
function mergeMap(s){ const m=s.merges; if(!m||!m.length) return null; let x=mergeMaps.get(m); if(!x){ x=new Map(); for(const g of m) for(let r=g.r1;r<=g.r2;r++) for(let c=g.c1;c<=g.c2;c++) x.set(addrOf(r,c),g); mergeMaps.set(m,x); } return x; }
function mergeAt(s,a){ const m=mergeMap(s); return m? m.get(a)||null : null; }
function masterOf(s,a){ const g=mergeAt(s,a); return g? addrOf(g.r1,g.c1) : a; }
function isCovered(s,a){ const g=mergeAt(s,a); return !!g&&addrOf(g.r1,g.c1)!==a; }
function spreadCell(s,a){ if(s.mergeBlank||!isCovered(s,a)) return null; const c=s.cells[a]; if(c&&c.v!=null&&c.v!=='') return null; return masterOf(s,a); }   // 左上の値を写すセルなら、左上の番地
function fmtCell(s,a){ const c=s.cells[a]; return c&&c.v!=null&&c.v!==''? c : isCovered(s,a)? s.cells[masterOf(s,a)] : c; }
function spreadValue(s,si,m){ const v=cellValue(m,si); if(typeof v==='string') return v; const c=s.cells[m]||{}; return typeof v==='number'&&(c.fmt==='date'||DATE_RE.test(c.v||''))? v : ''; }
function overlaps(a,b){ return a.r1<=b.r2&&b.r1<=a.r2&&a.c1<=b.c2&&b.c1<=a.c2; }
function splitMerge(s,si,g){ // ほどく。文字と日付は全部のセルに入れて、並べ替えても意味が通るようにする
  const m=addrOf(g.r1,g.c1), src=s.cells[m]||{}, v=s.mergeBlank? '' : spreadValue(s,si,m); s.merges=s.merges.filter(x=>x!==g); if(!s.merges.length) delete s.merges; if(v===''||g.r1===g.r2) return;   // 横だけの結合は見出しの飾りなので写さない
  for(let r=g.r1;r<=g.r2;r++){ const a=addrOf(r,g.c1); if(a!==m){ const t={...src,...(s.cells[a]||{})}; delete t.opts; t.v=/^=/.test(src.v)? '='+m : src.v; s.cells[a]=t; } } }
function toggleMerge(){ if(READONLY||REVIEW) return; if(editing) endEdit(true); const s=sheet(), q=selRange(), hit=(s.merges||[]).filter(g=>overlaps(g,q));
  if(hit.length){ pushUndo(); hit.forEach(g=>splitMerge(s,doc.active,g)); commit(); toast('結合をほどきました'); return; }
  if(q.r1===q.r2&&q.c1===q.c2){ toast('結合したい範囲を選んでから押してください'); return; } if(s.filter){ toast('フィルタを外してから結合してください'); return; }
  const ks=rangeAddrs(addrOf(q.r1,q.c1),addrOf(q.r2,q.c2)), m=ks[0], full=ks.filter(a=>rawIn(doc.active,a)!==''); pushUndo();
  if(full.length&&!full.includes(m)) s.cells[m]={...(s.cells[m]||{}),...s.cells[full[0]]}; const lost=full.slice(full.includes(m)?1:1).filter(a=>rawIn(doc.active,a)!==rawIn(doc.active,m)).length;
  ks.slice(1).forEach(a=>{ const c=s.cells[a]; if(c){ const t={...c}; delete t.v; s.cells[a]=t; cleanCell(a); } }); s.merges=[...(s.merges||[]),q]; if(q.r1===q.r2) s.cells[m]={...(s.cells[m]||{}),align:(s.cells[m]||{}).align||'c'}; selA=null; cur={r:q.r1,c:q.c1}; commit();
  toast(lost? '結合しました。左上以外にあった'+lost+'個の値は消えています（⌘Zで戻せます）' : '結合しました'); }
function tidyMerges(){ // 貼り付けなどで、隠れたセルに別の値が入った結合はほどく
  doc.sheets.forEach((s,si)=>{ if(!s.merges) return; for(const g of s.merges.slice()){ let bad=false; const m=addrOf(g.r1,g.c1), mv=rawIn(si,m); for(const a of rangeAddrs(m,addrOf(g.r2,g.c2))){ if(a===m) continue; const v=rawIn(si,a); if(v==='') continue; if(v===mv||v==='='+m){ const c={...s.cells[a]}; delete c.v; s.cells[a]=c; } else bad=true; } if(bad){ s.merges=s.merges.filter(x=>x!==g); if(!s.merges.length) delete s.merges; } } }); }
function remapMerges(s,axis,pos,delta){ if(!s.merges) return; const a=axis==='r'?'r1':'c1', b=axis==='r'?'r2':'c2', o=[]; for(const g0 of s.merges){ const g={...g0}; if(delta>0){ if(g[a]>=pos) g[a]++; if(g[b]>=pos) g[b]++; } else { if(g[a]>pos) g[a]--; if(g[b]>=pos) g[b]--; } if(g[b]>=g[a]&&(g.r1!==g.r2||g.c1!==g.c2)) o.push(g); } if(o.length) s.merges=o; else delete s.merges; }
function keepMasterOnDelete(s,si,axis,pos){ // 左上の行・列を消す時は、値を次のセルへ移す
  for(const g of s.merges||[]){ const first=axis==='r'? g.r1 : g.c1, last=axis==='r'? g.r2 : g.c2; if(first!==pos||last===first) continue; const m=addrOf(g.r1,g.c1), n=axis==='r'? addrOf(g.r1+1,g.c1) : addrOf(g.r1,g.c1+1); if(s.cells[m]) s.cells[n]={...s.cells[m]}; } }
function paintSpans(){ // 絞り込み中は結合を見せず、全部の行に文字を出す（行が隠れると結合の形が保てないため）
  const s=sheet(), tb=tbody(); spanned.forEach(td=>{ td.style.display=''; td.colSpan=1; td.rowSpan=1; td.classList.remove('mg','mgc'); }); spanned=[]; if(!s.merges) return; const show=!s.filter;
  for(const g of s.merges) for(let r=g.r1;r<=g.r2;r++) for(let c=g.c1;c<=g.c2;c++){ const td=tb.rows[r]&&tb.rows[r].cells[c+1]; if(!td) continue; spanned.push(td); const top=r===g.r1&&c===g.c1;
    if(!show&&g.r1!==g.r2){ if(!top) td.classList.add('mgc'); } else if(top){ td.colSpan=g.c2-g.c1+1; td.rowSpan=g.r2-g.r1+1; td.classList.add('mg'); } else td.style.display='none'; } }
let spanned=[];
function formulaRanges(){ // 式が見ている範囲の一覧
  const o=[]; doc.sheets.forEach((s,si)=>{ for(const a in s.cells){ const raw=s.cells[a].v; if(!raw||raw[0]!=='=') continue; let ast; try{ ast=parseFormula(raw.slice(1)); }catch(_){ continue; }
    const dig=nd=>{ if(!nd) return; if(nd.n==='ref'||nd.n==='range'){ const k=resolveSheet(nd,si), A=parseAddr(nd.v||nd.a), B=parseAddr(nd.v||nd.b); if(k>=0) o.push({si:k,r1:Math.min(A.r,B.r),r2:Math.max(A.r,B.r),c1:Math.min(A.c,B.c),c2:Math.max(A.c,B.c)}); return; } dig(nd.a); dig(nd.b); (nd.args||[]).forEach(dig); }; dig(ast); } }); return o; }
function exportFills(si,split){ // Excelへ渡す時に値を補うセル → 左上の番地。Excelでも同じ答えになるようにする
  const s=doc.sheets[si], o=new Map(); if(!s.merges||s.mergeBlank) return o; const used=formulaRanges().filter(x=>x.si===si);
  for(const g of s.merges){ const m=addrOf(g.r1,g.c1); if(spreadValue(s,si,m)==='') continue; const seen=used.some(u=>overlaps(u,g)); if(!seen&&!(split&&g.r2>g.r1)) continue;
    for(let r=g.r1;r<=g.r2;r++) for(let c=g.c1;c<=g.c2;c++){ if(r===g.r1&&c===g.c1) continue; if(!seen&&c>g.c1) continue; o.set(addrOf(r,c),m); } } return o; }
function mergeDiffs(cached){ // 取り込んだExcelの答えと、結合を読み替えたために変わった式
  const val=()=>cached.map(x=>{ const v=vals[x.si+'!'+x.a]; return isErr(v)? v.e : v; }), near=(a,b)=>typeof a==='number'&&typeof b==='number'? Math.abs(a-b)<=1e-9*Math.max(1,Math.abs(b)) : String(a??'')===String(b??''); const now=val(), keep=doc.sheets.map(s=>s.mergeBlank);
  doc.sheets.forEach(s=>{ if(s.merges) s.mergeBlank=1; }); recalc(); const plain=val(); doc.sheets.forEach((s,i)=>{ if(keep[i]) s.mergeBlank=keep[i]; else delete s.mergeBlank; }); recalc();
  return cached.map((x,i)=>({...x,now:now[i],plain:plain[i]})).filter(x=>near(x.plain,x.excel)&&!near(x.now,x.excel)); }
function showMergeDiffs(d){ const f=v=>typeof v==='number'? fmtNum(v,'num') : String(v??'')||'（空）', lab=x=>{ const p=parseAddr(x.a); return labelNear(x.si,p.r,p.c); };
  openModal(`<h3>結合セルの読み方で、答えが変わりました</h3><div class="note">元のExcelは、結合した左上のセルにしか値がないため、2行目からを数えていませんでした。CalcKitは結合した全部の行に同じ文字が入っているものとして計算します。</div>
    <div style="max-height:40vh;overflow:auto;margin-top:8px"><table class="cmp"><thead><tr><th style="text-align:left">セル</th><th>元のExcel</th><th>CalcKit</th></tr></thead><tbody>${d.slice(0,50).map(x=>`<tr><th>${escHtml(doc.sheets[x.si].name+'!'+x.a)}　${escHtml(lab(x))}</th><td>${escHtml(f(x.excel))}</td><td><b>${escHtml(f(x.now))}</b></td></tr>`).join('')}</tbody></table></div>${d.length>50?`<div class="note">ほか${d.length-50}件</div>`:''}
    <div class="modal-btns"><button class="m-cancel" id="mg-blank">元のExcelと同じ計算にする</button><button class="m-save" id="m-go">この読み方で使う</button></div>`,true);
  $('m-go').onclick=closeModal; $('mg-blank').onclick=()=>{ pushUndo(); doc.sheets.forEach(s=>{ if(s.merges) s.mergeBlank=1; }); commit(); closeModal(); toast('元のExcelと同じ計算にしました'); }; }

// ==== グリッド描画 ====
const $=id=>document.getElementById(id);
const thead=()=>$('grid-t').tHead, tbody=()=>$('grid-t').tBodies[0];
const DEFAULT_W=112;
function colWidth(c){ return sheet().colW[c]||DEFAULT_W; }
function buildGrid(){
  const t=$('grid-t');
  const tableWidth=48+Array.from({length:sheet().cols},(_,c)=>colWidth(c)).reduce((a,b)=>a+b,0);
  t.style.width=tableWidth+'px'; t.style.minWidth=tableWidth+'px';
  let h='<tr><th class="corner"></th>';
  for(let c=0;c<sheet().cols;c++)
    h+=`<th class="ch" data-c="${c}" style="width:${colWidth(c)}px;min-width:${colWidth(c)}px">${colName(c)}<span class="colgrip" data-c="${c}"></span></th>`;
  t.tHead.innerHTML=h+'</tr>';
  let b='';
  for(let r=0;r<sheet().rows;r++){
    const rh=(sheet().rowH&&sheet().rowH[r])? ` style="height:${sheet().rowH[r]}px"` : '';
    b+=`<tr${rh}><th class="rh" data-r="${r}">${r+1}<span class="rowgrip" data-r="${r}"></span></th>`;
    for(let c=0;c<sheet().cols;c++) b+=`<td id="c-${r}-${c}"></td>`;
    b+='</tr>';
  }
  t.tBodies[0].innerHTML=b;
  refreshCells();
  if(sheet().filter) applyFilterView(); else { fltHidden=0; markFilterCols(); }
  applyFreeze(); paintSel(); renderTabs(); drawTry(); laterCheck();
}
function refreshCells(){
  prepBars();                                  // 条件付き書式データバーの範囲内 最小/最大を先に求める
  numCells.length=0;                           // この描画で見つけた数のセル（C2: 幅に入らない数の ### 表示に使う）
  const changed=[], trs=$('grid-t').tBodies[0].rows, sh=sheet(), names=colNames(sh.cols);
  for(let r=0;r<sh.rows;r++){ const tds=trs[r]&&trs[r].cells; if(!tds) continue; for(let c=0;c<sh.cols;c++){
    const td=tds[c+1]; if(!td) continue;       // 先頭は行番号
    const a=names[c]+(r+1);
    const v=V(a), shown=displayOf(a);
    const fhd=isFilterHeader(r,c);
    const cl=sheet().cells[a];
    const al=cl&&cl.align? {l:'al',c:'ac',r:'ar'}[cl.align]||'' : '';
    const vl=cl&&cl.valign? {t:'vt',m:'vm',b:'vb'}[cl.valign]||'' : '';
    const spill=!fhd&&shown!==''&&typeof v!=='number'&&!isErr(v)&&!(cl&&cl.wrap)&&(!cl||!cl.align||cl.align==='l');
    const stop=shown!=='';
    const cls=(fhd?'fhd ':'')+(typeof v==='number'?'num ':'')+(isErr(v)?'err ':'')+(cl&&cl.bold?'bold ':'')
      +(al?al+' ':'')+(vl?vl+' ':'')+(cl&&cl.wrap?'wrap ':'')+(cl&&cl.fill?'fill-'+cl.fill+' ':'')+(cl&&cl.borderTop?'bt-'+cl.borderTop+' ':'')
      +(spill?'spill ':'')+(stop?'spill-stop ':'');
    // 数のセルだけ控える。文字セルは今までどおりスピル・折り返しのまま（### にはしない）。
    const num=!fhd&&typeof v==='number'&&!isErr(v)? {td,c,full:shown} : null;
    if(num) numCells.push(num);
    const st=fhd? null : cfStyleAt(a,r,c,v);   // 静的なセル色（xlsx取り込み/Kiro生成）＋条件付き書式
    // 見た目が前回と同じセルには触らない。全セルを書き直すと、1セルの変更でも表全体の配置計算が走って重い
    const key=fhd? null : shown+'\n'+cls+'\n'+(st? [st.bg,st.color,st.bold,st.bar,st.barColor].join('|') : '');
    if(key!==null&&td._look===key) continue;
    td._look=key;
    if(fhd) paintFilterHead(td,c,shown); else { td.textContent=shown; td.title=''; }  // 文字セル・空セルはホバーなし（### の名残を消す）
    td.className=cls;
    applyCellStyle(td,st);
    if(num) changed.push(num);
  } }
  if(sheet().freeze&&sheet().freeze.r) applyFreeze();
  paintSpans(); paintMarks();
  applyNumClip(null,changed);                  // C2: 列幅に入らない数は ### にして全体値を title へ（2026-11-15）
  paintSel();
}
// ==== C2: 幅に入らない数は「###」（2026-11-15）====
// 🚫 以前は #grid-t td{overflow:hidden} で、入らない数（¥1,000,000,000 など）が
//    知らせなしに途中で切れて ¥1,000,000 のように見えていた。Excel と同じく入らない数は
//    「###」を見せ、全体の値は title（ホバー）と数式バーで読めるようにする。
//    文字セルは対象外（今までどおりスピル・折り返し）。列幅変更・再計算のたびに付け外しする。
let numCells=[];   // refreshCells が毎回詰め直す {td,c,full}。snapshot には残さない。
function applyNumClip(onlyCol,only){
  only=only&&only.filter(n=>n.td.style.display!=='none');
  const list = only||((onlyCol==null)? numCells : numCells.filter(n=>n.c===onlyCol));
  // ①まず全体値に戻す（戻してから測らないと、### の幅で測って誤判定する）
  for(const n of list){ n.td.textContent=n.full; n.td.title=''; n.td.classList.remove('ovf'); }
  // ②入りきらないセルを拾う（書き戻し後に一度だけ測る。右寄せでも scrollWidth は中身の幅）
  const over=[];
  for(const n of list){ if(n.td.scrollWidth > n.td.clientWidth+1) over.push(n); }
  // ③### を見せ、全体値はホバー（title）で読めるようにする。数式バーは rawOf 由来で元から全体値
  for(const n of over){ n.td.textContent='###'; n.td.title=n.full; n.td.classList.add('ovf'); }
}
// ==== 条件付き書式＋静的なセル色（塗り/文字色/太字/データバー）====
// 規則は sheet().condfmt に保存（.calc.json へ入るので Kiro 生成の表にも仕込める）。
// 規則の形: {kind:'cell', range:{r1,c1,r2,c2}, op:'>='|'<='|'between'|'contains'|'empty',
//            v1, v2, text, bg:'#rrggbb', color:'#rrggbb', bold:1}
//          {kind:'databar', range:{...}, barColor:'#rrggbb'}
const barBounds=new Map();   // databar規則→{lo,hi}（毎refreshで作り直す・snapshotには残さない）
function prepBars(){
  barBounds.clear();
  const rules=sheet().condfmt; if(!rules) return;
  for(const rule of rules){
    if(!rule||rule.kind!=='databar'||!rule.range) continue;
    const rg=rule.range; let mn=Infinity,mx=-Infinity;
    for(let r=rg.r1;r<=rg.r2;r++) for(let c=rg.c1;c<=rg.c2;c++){
      const x=V(addrOf(r,c)); if(typeof x==='number'){ if(x<mn)mn=x; if(x>mx)mx=x; }
    }
    if(mx!==-Infinity) barBounds.set(rule,{lo:Math.min(0,mn),hi:Math.max(0,mx)});
  }
}
function inCfRange(rg,r,c){ return rg&&r>=rg.r1&&r<=rg.r2&&c>=rg.c1&&c<=rg.c2; }
function cfMatch(rule,v,a){
  const op=rule.op;
  if(op==='empty') return v==null||v==='';
  if(op==='contains'){ const t=String(rule.text==null?'':rule.text); if(t==='')return false;
    return String(v==null?'':displayOf(a)).indexOf(t)>=0; }
  const n=(typeof v==='number')?v:parseFloat(v);
  if(!isFinite(n)) return false;
  if(op==='>=') return n>=(+rule.v1);
  if(op==='<=') return n<=(+rule.v1);
  if(op==='between'){ const a1=+rule.v1,a2=+rule.v2; return n>=Math.min(a1,a2)&&n<=Math.max(a1,a2); }
  return false;
}
function dataBarPct(rule,v){
  if(typeof v!=='number') return null;
  const b=barBounds.get(rule); if(!b) return null;
  if(b.hi===b.lo) return v>0?100:0;
  return Math.max(0,Math.min(100,(v-b.lo)/(b.hi-b.lo)*100));
}
function cfStyleAt(a,r,c,v){     // 当該セルに効く最終スタイル（なければnull）
  const cl=sheet().cells[a];
  let bg=(cl&&cl.bg)||'', color=(cl&&cl.color)||'', bold=false, bar=null, barColor='';
  const rules=sheet().condfmt;
  if(rules) for(const rule of rules){
    if(!rule||!inCfRange(rule.range,r,c)) continue;
    if(rule.kind==='databar'){ const w=dataBarPct(rule,v); if(w!=null){ bar=w; barColor=rule.barColor||'#9cc3ea'; } }
    else if(cfMatch(rule,v,a)){ if(rule.bg)bg=rule.bg; if(rule.color)color=rule.color; if(rule.bold)bold=true; }
  }
  if(!bg&&!color&&!bold&&bar==null) return null;
  return {bg,color,bold,bar:(bar==null?null:Math.round(bar)),barColor};
}
function applyCellStyle(td,st){               // st=cfStyleAt の結果。見出し行（フィルタ）は null
  if(!st){ td.style.background=''; td.style.color=''; td.style.fontWeight=''; return; }
  if(st.bar!=null){ td.style.background='linear-gradient(90deg,'+st.barColor+' '+st.bar+'%,transparent '+st.bar+'%)'; }
  else td.style.background=st.bg||'';
  td.style.color=st.color||'';
  td.style.fontWeight=st.bold?'700':'';
}
function normRange(rg){ return {r1:Math.min(rg.r1,rg.r2),c1:Math.min(rg.c1,rg.c2),
  r2:Math.max(rg.r1,rg.r2),c2:Math.max(rg.c1,rg.c2)}; }
function addCondRule(rule){
  if(READONLY)return false;
  if(!rule) return false;
  pushUndo();
  const rg=normRange(rule.range||selRange());
  const r={kind:rule.kind||'cell',range:rg};
  if(r.kind==='databar'){ r.barColor=rule.barColor||'#9cc3ea'; }
  else{ r.op=rule.op||'>='; if(rule.v1!=null)r.v1=+rule.v1; if(rule.v2!=null)r.v2=+rule.v2;
    if(rule.text!=null)r.text=String(rule.text);
    if(rule.bg)r.bg=rule.bg; if(rule.color)r.color=rule.color; if(rule.bold)r.bold=1; }
  (sheet().condfmt||(sheet().condfmt=[])).push(r);
  recalc(); refreshCells(); markDirty();
  return r;
}
function removeCondRule(i){ if(READONLY)return false; const rs=sheet().condfmt; if(!rs||!rs[i])return false;
  pushUndo(); rs.splice(i,1); if(!rs.length)delete sheet().condfmt; recalc(); refreshCells(); markDirty(); return true; }
function clearCondRules(){ if(READONLY)return false; if(!sheet().condfmt)return false;
  pushUndo(); delete sheet().condfmt; recalc(); refreshCells(); markDirty(); return true; }
// ==== 選択 ====
function selRange(){
  const a=selA||cur;
  return {r1:Math.min(a.r,cur.r),c1:Math.min(a.c,cur.c),r2:Math.max(a.r,cur.r),c2:Math.max(a.c,cur.c)};
}
let painted=[];
function paintSel(){
  for(const el of painted) el.classList.remove('sel','cur');
  document.querySelectorAll('#grid-t th.hl').forEach(e=>e.classList.remove('hl'));
  painted=[];
  const s=selRange();
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const td=$('c-'+r+'-'+c); if(td){ td.classList.add('sel'); painted.push(td); } }
  const cu=$('c-'+cur.r+'-'+cur.c); if(cu){ cu.classList.add('cur'); painted.push(cu); }
  document.querySelectorAll(`#grid-t th.ch`).forEach(th=>{ const c=+th.dataset.c; if(c>=s.c1&&c<=s.c2) th.classList.add('hl'); });
  document.querySelectorAll(`#grid-t th.rh`).forEach(th=>{ const r=+th.dataset.r; if(r>=s.r1&&r<=s.r2) th.classList.add('hl'); });
  positionBox($('sel-box'),s);
  positionDdBtn();
  updateFxBar(); updateStatus();
}
function positionDdBtn(){ // 単一セル選択かつ選択肢つきセルなら右端に▾
  const b=$('dd-btn'); if(!b) return;
  const s=selRange();
  const cl=sheet().cells[addrOf(cur.r,cur.c)];
  const single=(s.r1===s.r2&&s.c1===s.c2);
  const td=$('c-'+cur.r+'-'+cur.c);
  if(!single||!cl||!cl.opts||!td){ b.style.display='none'; return; }
  b.hidden=false;
  b.textContent='▼';
  b.style.left=(td.offsetLeft+td.offsetWidth-28)+'px';
  b.style.width='28px';
  b.style.zIndex='20';
  b.style.top=td.offsetTop+'px';
  b.style.height=td.offsetHeight+'px';
  b.style.display='block';
}
function positionBox(box,s){ // 範囲の外周にオーバーレイ枠を置く
  const ga=mergeAt(sheet(),addrOf(s.r1,s.c1)), gb=mergeAt(sheet(),addrOf(s.r2,s.c2)), on=g=>!sheet().filter||g.r1===g.r2;
  const a=ga&&on(ga)? $('c-'+ga.r1+'-'+ga.c1) : $('c-'+s.r1+'-'+s.c1), b=gb&&on(gb)? $('c-'+gb.r1+'-'+gb.c1) : $('c-'+s.r2+'-'+s.c2);
  if(!a||!b){ box.style.display='none'; return; }
  if(a.offsetParent===null||b.offsetParent===null){ box.style.display='none'; return; } // 絞り込みで隠れている行
  box.style.left=a.offsetLeft+'px'; box.style.top=a.offsetTop+'px';
  box.style.width=(b.offsetLeft+b.offsetWidth-a.offsetLeft)+'px';
  box.style.height=(b.offsetTop+b.offsetHeight-a.offsetTop)+'px';
  box.style.display='block';
}

function updateFxBar(){
  const a=addrOf(cur.r,cur.c);
  $('fx-addr').value=a;
  if(document.activeElement!==$('fx')) $('fx').value=rawOf(a);
}
function updateStatus(){
  const s=selRange();
  const single=(s.r1===s.r2&&s.c1===s.c2);
  $('st-sel').textContent=single? addrOf(cur.r,cur.c) : addrOf(s.r1,s.c1)+':'+addrOf(s.r2,s.c2);
  const nums=[];
  for(let r=s.r1;r<=s.r2;r++){ if(!rowVisible(r)) continue;   // 絞り込みで隠れた行は数えない
    for(let c=s.c1;c<=s.c2;c++){ const v=V(addrOf(r,c)); if(typeof v==='number') nums.push(v); } }
  $('st-sum').textContent=nums.length? fmtNum(nums.reduce((a,b)=>a+b,0),'num') : '-';
  $('st-avg').textContent=nums.length? fmtNum(nums.reduce((a,b)=>a+b,0)/nums.length,'num') : '-';
  $('st-cnt').textContent=nums.length||'-';
  const fe=$('st-flt');
  if(fe){
    const f=sheet().filter;
    fe.textContent=(f&&fltHidden)? '絞り込み '+fltHidden+'行を非表示' : '';
  }
}

// ==== 変更・Undo ====
function snapshot(){ if(doc.plans) syncPlan(); return JSON.stringify({name:doc.name,sheets:doc.sheets,active:doc.active,...(doc.plans?{plans:doc.plans}:{}),...(doc.review&&Object.keys(doc.review.cells||{}).length?{review:doc.review}:{}),...(doc.okay?{okay:doc.okay}:{})}); }
function pushUndo(){ if(READONLY)return false; undoStack.push(snapshot()); if(undoStack.length>80)undoStack.shift(); redoStack=[]; }
function gridShape(){ const s=sheet(); // 表の骨組み。ここが同じなら、取り消しでも骨組みは作り直さない
  return JSON.stringify([doc.active,s.rows,s.cols,s.colW,s.rowH,s.filter||0,s.freeze||0,doc.sheets.map(x=>x.name)]); }
function restore(s){ if(READONLY)return false; const was=gridShape(); doc=JSON.parse(s); astCache.clear(); recalc();
  if(gridShape()===was) refreshCells(); else buildGrid(); markDirty(); drawTry(); laterCheck(); }
function undo(){ if(READONLY||!undoStack.length)return false; redoStack.push(snapshot()); restore(undoStack.pop()); }
function redo(){ if(READONLY||!redoStack.length)return false; undoStack.push(snapshot()); restore(redoStack.pop()); }
function markDirty(){ if(READONLY)return false; dirty=true; $('bsave').classList.add('dirty');
  clearTimeout(markDirty._t); markDirty._t=setTimeout(autosave,600); }
let autosaveFailed=false;
function autosave(){ if(READONLY)return false;
  try{ localStorage.setItem(STORAGE_KEY,snapshot());
    if(autosaveFailed){ autosaveFailed=false; setSaveStatus('復旧: ブラウザ内'); } return true; }
  catch(e){ // 容量（約5MB）超え。黙ると「復旧できる」と思ったまま閉じてしまう
    if(!autosaveFailed) toast('表が大きく、ブラウザ内の自動保存ができません。「保存」でファイルに残してください');
    autosaveFailed=true; setSaveStatus('⚠ 自動保存できません（容量超過）'); return false; } }
function commit(){ if(READONLY)return false; tidyMerges(); recalc(); refreshCells(); markDirty(); if(tryOpen()){ syncPlan(); updateTry(); } laterCheck(); }
function ensureSize(r,c){ // 範囲外アクセス時にグリッドを自動拡張
  let grew=false;
  if(r>=sheet().rows){ sheet().rows=r+1; grew=true; }
  if(c>=sheet().cols){ sheet().cols=c+1; grew=true; }
  return grew;
}
function setCellAndRecalc(a,v){ a=masterOf(sheet(),a); if(!cellEditable(a))return false; pushUndo();
  const p=parseAddr(a); const grew=p? ensureSize(p.r,p.c) : false;
  setRaw(a,v);
  if(grew){ recalc(); buildGrid(); markDirty(); } else commit(); }

// ==== セル編集 ====
const ed=()=>$('cell-ed');
let editing=false;
function startEdit(initial){
  if(!cellEditable(addrOf(cur.r,cur.c)))return false;
  const td=$('c-'+cur.r+'-'+cur.c); if(!td) return;
  const gw=$('grid-inner').getBoundingClientRect(), tr=td.getBoundingClientRect();
  const e=ed();
  e.style.left=(tr.left-gw.left)+'px'; e.style.top=(tr.top-gw.top)+'px';
  e.style.width=Math.max(tr.width,120)+'px'; e.style.height=tr.height+'px';
  e.style.display='block';
  e.value=(initial!=null)? initial : rawOf(addrOf(cur.r,cur.c));
  e.focus(); if(initial==null) e.select();
  editing=true;
}
function endEdit(save,move){
  if(!editing) return;
  const v=ed().value; ed().style.display='none'; editing=false; endPoint(); hideFnHelp();
  if(save) setCellAndRecalc(addrOf(cur.r,cur.c),v);
  $('grid-wrap').focus();
  if(move==='down') moveCur(1,0); else if(move==='right') moveCur(0,1);
}

function moveCur(dr,dc,extend){
  let nr=Math.max(0,Math.min(sheet().rows-1,cur.r+dr));
  const nc=Math.max(0,Math.min(sheet().cols-1,cur.c+dc));
  if(dr!==0&&sheet().filter) nr=nextVisibleRow(nr,dr>0?1:-1,cur.r); // 隠れている行は飛ばす
  if(extend){ if(!selA) selA={...cur}; } else selA=null;
  const g0=!sheet().filter&&mergeAt(sheet(),addrOf(cur.r,cur.c)); let c2=nc;
  if(g0&&!extend){ if(dr>0) nr=Math.min(sheet().rows-1,g0.r2+1); if(dc>0) c2=Math.min(sheet().cols-1,g0.c2+1); }
  cur={r:nr,c:c2}; const g1=!extend&&!sheet().filter&&mergeAt(sheet(),addrOf(nr,c2)); if(g1) cur={r:g1.r1,c:g1.c1};
  paintSel(); scrollToCur();
}
function scrollToCur(){
  const td=$('c-'+cur.r+'-'+cur.c); if(!td)return;
  const w=$('grid-wrap'), tr=td.getBoundingClientRect(), wr=w.getBoundingClientRect();
  const f=sheet().freeze||{r:0,c:0};
  if(cur.c>=f.c&&tr.left<wr.left+52+frozen.w) w.scrollLeft-=wr.left+52+frozen.w-tr.left;
  if(tr.right>wr.right) w.scrollLeft+=tr.right-wr.right+4;
  if(cur.r>=f.r&&tr.top<wr.top+32+frozen.h) w.scrollTop-=wr.top+32+frozen.h-tr.top;
  if(tr.bottom>wr.bottom) w.scrollTop+=tr.bottom-wr.bottom+4;
}

// ==== クリップボード（Excel相互TSV＋内部の式シフト） ====
let clipInternal=null; // {sig, rows:[[raw..]], r, c}
function buildTSV(s){
  const lines=[];
  for(let r=s.r1;r<=s.r2;r++){ const row=[];
    for(let c=s.c1;c<=s.c2;c++) row.push(displayOf(addrOf(r,c)));
    lines.push(row.join('\t')); }
  return lines.join('\n');
}
function copySel(e,cut){
  const s=selRange(); const tsv=buildTSV(s);
  const rows=[];
  for(let r=s.r1;r<=s.r2;r++){ const row=[];
    for(let c=s.c1;c<=s.c2;c++){ const cl=sheet().cells[addrOf(r,c)]||{};
      row.push({v:cl.v??'',fmt:cl.fmt,bold:cl.bold,align:cl.align,valign:cl.valign,wrap:cl.wrap,
        opts:cl.opts?[...cl.opts]:undefined}); }
    rows.push(row); }
  clipInternal={sig:tsv,rows:rows,r:s.r1,c:s.c1};
  if(e&&e.clipboardData){ e.clipboardData.setData('text/plain',tsv); e.preventDefault(); }
  if(cut){ pushUndo();
    for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++) setRaw(addrOf(r,c),'');
    commit(); }
}
function mapOutsideQuotes(f,fn){ // 文字列リテラルを守って置換
  return f.split('"').map((seg,i)=> i%2? seg : fn(seg)).join('"');
}
const SHEETREF_RE=/('[^']*'|[A-Za-z0-9_.\u00C0-\uFFFF]+)!\$?[A-Z]+\$?[0-9]+/g;
function maskSheetRefs(f,fn){ // シート越し参照（収支!N21等）はシフトさせない（固定扱い）
  const bag=[];
  const masked=f.replace(SHEETREF_RE,m=>{ bag.push(m); return '\u0001'+(bag.length-1)+'\u0001'; });
  return fn(masked).replace(/\u0001(\d+)\u0001/g,(_,i)=>bag[+i]);
}
function shiftRelative(f,dr,dc){ // コピペ時の相対参照シフト
  return mapOutsideQuotes(f,seg=>maskSheetRefs(seg,s=>s.replace(REF_RE,(m,d1,col,d2,row)=>{
    let c=colIndex(col), r=parseInt(row,10)-1;
    if(!d1) c+=dc; if(!d2) r+=dr;
    if(c<0||r<0) return '#REF!';
    return d1+colName(c)+d2+(r+1);
  })));
}
function pasteAt(text){
  if(READONLY||REVIEW)return false;
  pushUndo();
  const useInternal=clipInternal&&clipInternal.sig===text.replace(/\r/g,'').replace(/\n$/,'');
  const rows=useInternal? clipInternal.rows
    : text.replace(/\r/g,'').replace(/\n$/,'').split('\n').map(l=>l.split('\t'));
  const maxW=Math.max(0,...rows.map(r=>r.length));
  const grew=ensureSize(cur.r+rows.length-1,cur.c+maxW-1);
  for(let i=0;i<rows.length;i++) for(let j=0;j<rows[i].length;j++){
    const r=cur.r+i, c=cur.c+j, a=addrOf(r,c);
    if(useInternal){ // 内部コピペは書式・選択肢ごと（式は相対シフト）
      const m=rows[i][j]; let v=m.v;
      if(v&&v[0]==='=') v='='+shiftRelative(v.slice(1),cur.r-clipInternal.r,cur.c-clipInternal.c);
      delete sheet().cells[a];
      setRaw(a,v);
      if(m.fmt||m.bold||m.align||m.valign||m.opts||m.wrap){
        const d2=sheet().cells[a]||(sheet().cells[a]={});
        if(m.fmt)d2.fmt=m.fmt; if(m.bold)d2.bold=1;
        if(m.align)d2.align=m.align; if(m.valign)d2.valign=m.valign;
        if(m.opts)d2.opts=[...m.opts]; if(m.wrap)d2.wrap=1;
      }
    }else setRaw(a,rows[i][j]);
  }
  if(grew){ tidyMerges(); recalc(); buildGrid(); markDirty(); } else commit();
}

// ==== 行・列の挿入/削除（式の参照を書き換え） ====
function shiftRefs(f,axis,pos,delta){
  if(delta<0) f=maskSheetRefs(f,g=>mapOutsideQuotes(g,t=>t.replace(/(\$?)([A-Z]+)(\$?)([0-9]+):(\$?)([A-Z]+)(\$?)([0-9]+)/g,(m,a,b,c,d,a2,b2,c2,d2)=>{   // 範囲の端の行・列を消した時は、範囲を1つ縮める（Excelと同じ）
    if(axis==='r'){ if(+d===+d2) return m; if(+d-1===pos) return a+b+c+(+d+1)+':'+a2+b2+c2+d2; if(+d2-1===pos) return a+b+c+d+':'+a2+b2+c2+(+d2-1); return m; }
    const x=colIndex(b), y=colIndex(b2); if(x===y) return m; if(x===pos) return a+colName(x+1)+c+d+':'+a2+b2+c2+d2; if(y===pos) return a+b+c+d+':'+a2+colName(y-1)+c2+d2; return m; }))); // axis:'r'|'c'
  return mapOutsideQuotes(f,seg=>maskSheetRefs(seg,s=>s.replace(REF_RE,(m,d1,col,d2,row)=>{
    let c=colIndex(col), r=parseInt(row,10)-1;
    const t=(axis==='r')? r : c;
    if(delta<0&&t===pos) return '#REF!';
    if(t>=pos+(delta<0?1:0)&&t>=pos){ if(axis==='r') r+=delta; else c+=delta; }
    if(r<0||c<0) return '#REF!';
    return d1+colName(c)+d2+(r+1);
  })));
}
function remapCells(axis,pos,delta){
  if(delta<0) keepMasterOnDelete(sheet(),doc.active,axis,pos);
  const nc={};
  for(const a in sheet().cells){
    const p=parseAddr(a); let {r,c}=p;
    const t=(axis==='r')? r : c;
    if(delta<0&&t===pos) continue;            // 削除された行/列のセルは捨てる
    if(t>=pos+(delta<0?1:0)&&t>=pos){ if(axis==='r') r+=delta; else c+=delta; }
    const cell={...sheet().cells[a]};
    if(cell.v&&cell.v[0]==='=') cell.v='='+shiftRefs(cell.v.slice(1),axis,pos,delta);
    nc[addrOf(r,c)]=cell;
  }
  sheet().cells=nc; remapPlans(sheet().name,axis,pos,delta); remapMerges(sheet(),axis,pos,delta);
  if(axis==='c'){ const nw={};
    for(const k in sheet().colW){ let c=+k;
      if(delta<0&&c===pos) continue;
      if(c>=pos+(delta<0?1:0)&&c>=pos) c+=delta;
      nw[c]=sheet().colW[k]; }
    sheet().colW=nw; }
}
function insertRow(pos){ if(READONLY)return false; pushUndo(); remapCells('r',pos,1); sheet().rows++; astCache.clear(); recalc(); buildGrid(); markDirty(); }
function deleteRow(pos){ if(READONLY||sheet().rows<=1)return false; pushUndo(); remapCells('r',pos,-1); sheet().rows--; astCache.clear();
  if(cur.r>=sheet().rows)cur.r=sheet().rows-1; recalc(); buildGrid(); markDirty(); }
function insertCol(pos){ if(READONLY)return false; pushUndo(); remapCells('c',pos,1); sheet().cols++; astCache.clear(); recalc(); buildGrid(); markDirty(); }
function deleteCol(pos){ if(READONLY||sheet().cols<=1)return false; pushUndo(); remapCells('c',pos,-1); sheet().cols--; astCache.clear();
  if(cur.c>=sheet().cols)cur.c=sheet().cols-1; recalc(); buildGrid(); markDirty(); }

// ==== 書式 ====
function cleanCell(a){ const cl=sheet().cells[a];
  if(cl&&cl.v==null&&!cl.fmt&&!cl.bold&&!cl.align&&!cl.valign&&!cl.opts&&!cl.wrap) delete sheet().cells[a]; }
function applyFmt(fmt){
  if(READONLY||REVIEW)return false;
  pushUndo(); const s=selRange();
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const a=addrOf(r,c);
    if(fmt===null){ const cl=sheet().cells[a];
      if(cl){ delete cl.fmt; delete cl.bold; delete cl.align; delete cl.valign; delete cl.wrap; cleanCell(a); } }
    else (sheet().cells[a]||(sheet().cells[a]={})).fmt=fmt;
  }
  commit();
}
function applyAlign(prop,val){ // prop:'align'(l/c/r)|'valign'(t/m/b)。同じ値をもう一度で解除
  if(READONLY||REVIEW)return false;
  pushUndo(); const s=selRange();
  const a0=sheet().cells[addrOf(s.r1,s.c1)];
  const off=a0&&a0[prop]===val;
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const a=addrOf(r,c);
    if(off){ const cl=sheet().cells[a]; if(cl){ delete cl[prop]; cleanCell(a); } }
    else (sheet().cells[a]||(sheet().cells[a]={}))[prop]=val;
  }
  commit();
}
function toggleWrap(){ // 折り返して全体を表示（行の高さは中身に合わせて伸びる）
  if(READONLY||REVIEW)return false;
  pushUndo(); const s=selRange();
  const a0=sheet().cells[addrOf(s.r1,s.c1)]; const on=!(a0&&a0.wrap);
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const a=addrOf(r,c);
    if(on) (sheet().cells[a]||(sheet().cells[a]={})).wrap=1;
    else { const cl=sheet().cells[a]; if(cl){ delete cl.wrap; cleanCell(a); } }
  }
  commit();
}
function setOpts(list){ // 選択範囲にプルダウン選択肢を設定（nullで解除）
  if(READONLY||REVIEW)return false;
  pushUndo(); const s=selRange();
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const a=addrOf(r,c);
    if(!list||!list.length){ const cl=sheet().cells[a]; if(cl){ delete cl.opts; cleanCell(a); } }
    else (sheet().cells[a]||(sheet().cells[a]={})).opts=[...list];
  }
  commit();
}
function showOptsModal(){
  const cl=sheet().cells[addrOf(cur.r,cur.c)];
  const cur0=(cl&&cl.opts)? cl.opts.join('\n') : '';
  openModal(`<h3>プルダウンの選択肢</h3>
    <label>選択肢（1行に1つ。空にすると解除）</label>
    <textarea id="dd-list" rows="6">${escHtml(cur0)}</textarea>
    <div class="note">選択範囲のセルに適用。セルを選ぶと右に▾が出て、クリックで選べる（手入力も可）</div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">キャンセル</button>
    <button class="m-save" id="m-go">適用</button></div>`);
  $('m-go').onclick=()=>{
    const list=$('dd-list').value.split('\n').map(s=>s.trim()).filter(Boolean);
    setOpts(list); closeModal();
  };
}
function toggleBold(){
  if(READONLY||REVIEW)return false;
  pushUndo(); const s=selRange();
  const a0=addrOf(s.r1,s.c1); const on=!(sheet().cells[a0]&&sheet().cells[a0].bold);
  for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++){
    const a=addrOf(r,c);
    if(on) (sheet().cells[a]||(sheet().cells[a]={})).bold=1;
    else { const cl=sheet().cells[a]; if(cl){ delete cl.bold; if(cl.v==null&&!cl.fmt) delete sheet().cells[a]; } }
  }
  commit();
}

// ==== 入出力 ====
function download(name,content,mime){
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([content],{type:mime||'text/plain'}));
  a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),3000);
}
let saveFileHandle=null;
function setSaveStatus(text){ const el=$('save-status'); if(el){el.textContent=text;el.title=text;} }
function clearSaveTarget(){ saveFileHandle=null; setSaveStatus('復旧: ブラウザ内'); }
function savedTo(name,downloaded){
  dirty=false; $('bsave').classList.remove('dirty');
  setSaveStatus((downloaded?'DL: ':'保存先: ')+name);
}
async function saveDocument(saveAs){
  if(READONLY)return false;
  autosave();
  const name=(doc.name||'sheet').replace(/[\\/:*?"<>|]/g,'_')+'.calc.json';
  const content=snapshot();
  if(typeof window.showSaveFilePicker!=='function'){
    download(name,content,'application/json'); savedTo(name,true); return;
  }
  try{
    if(saveAs)saveFileHandle=null;
    if(!saveFileHandle)saveFileHandle=await window.showSaveFilePicker({
      id:'calckit-document',suggestedName:name,
      types:[{description:'CalcKit JSON',accept:{'application/json':['.calc.json','.json']}}]
    });
    const writable=await saveFileHandle.createWritable();
    await writable.write(content); await writable.close();
    savedTo(saveFileHandle.name,false); toast('保存しました: '+saveFileHandle.name);
  }catch(e){
    if(e&&e.name==='AbortError')return;
    alert('保存に失敗しました: '+(e.message||e));
  }
}
function loadOpenedText(name,text,handle){
  if(name.toLowerCase().endsWith('.json')){
    try{
      const d=JSON.parse(text); if(!d.cells&&!d.sheets)throw 0;
      pushUndo(); doc=normalizeDoc(d); astCache.clear(); recalc(); buildGrid(); setName(doc.name);
      saveFileHandle=handle||null; if(changes().length) toggleCheck(true,'chg'); autosave(); dirty=false; $('bsave').classList.remove('dirty');
      setSaveStatus(saveFileHandle?'保存先: '+saveFileHandle.name:'復旧: ブラウザ内');
    }catch(_){ alert('CalcKitのJSONではありません'); }
  }else{
    clearSaveTarget(); importCSVText(text,name.replace(/\.(csv|tsv|txt)$/i,''));
  }
}
async function openDocument(){
  if(READONLY)return false;
  if(typeof window.showOpenFilePicker==='function'){
    try{
      const handles=await window.showOpenFilePicker({
        id:'calckit-document',multiple:false,
        types:[{description:'CalcKit / Excel / CSV',accept:{'application/json':['.calc.json','.json'],
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':['.xlsx','.xlsm'],
          'text/plain':['.csv','.tsv','.txt']}}]
      });
      const handle=handles[0],file=await handle.getFile();
      if(/\.(xlsx|xlsm|xlsb)$/i.test(file.name)){ importXlsxArrayBuffer(file.name,await file.arrayBuffer()); return; }
      loadOpenedText(file.name,decodeText(await file.arrayBuffer()),handle); return;
    }catch(e){ if(e&&e.name==='AbortError')return; alert('ファイルを開けません: '+(e.message||e)); return; }
  }
  const inp=document.createElement('input'); inp.type='file'; inp.accept='.json,.csv,.tsv,.txt,.xlsx,.xlsm';
  inp.onchange=()=>{ const file=inp.files[0]; if(!file)return;
    if(/\.(xlsx|xlsm|xlsb)$/i.test(file.name)){
      const rd=new FileReader(); rd.onload=()=>importXlsxArrayBuffer(file.name,rd.result); rd.readAsArrayBuffer(file); return; }
    const rd=new FileReader(); rd.onload=()=>loadOpenedText(file.name,decodeText(rd.result),null); rd.readAsArrayBuffer(file); };
  inp.click();
}
function usedRange(){
  let r2=0,c2=0,found=false;
  for(const a in sheet().cells){ if(sheet().cells[a].v==null)continue;
    const p=parseAddr(a); r2=Math.max(r2,p.r); c2=Math.max(c2,p.c); found=true; }
  return found? {r1:0,c1:0,r2,c2} : {r1:0,c1:0,r2:0,c2:0};
}
function currentRegion(r0,c0){ // 指定セル周辺の連続データ塊（Excelのカレント領域）
  let r1=r0,r2=r0,c1=c0,c2=c0;
  const has=(r,c)=>{ const cl=sheet().cells[addrOf(r,c)]; return (cl&&cl.v!=null&&cl.v!=='')||isCovered(sheet(),addrOf(r,c)); };
  let changed=true;
  while(changed){ changed=false;
    if(r1>0) for(let c=c1;c<=c2;c++) if(has(r1-1,c)){ r1--; changed=true; break; }
    if(r2<sheet().rows-1) for(let c=c1;c<=c2;c++) if(has(r2+1,c)){ r2++; changed=true; break; }
    if(c1>0) for(let r=r1;r<=r2;r++) if(has(r,c1-1)){ c1--; changed=true; break; }
    if(c2<sheet().cols-1) for(let r=r1;r<=r2;r++) if(has(r,c2+1)){ c2++; changed=true; break; }
  }
  return {r1,c1,r2,c2};
}
function largestRegion(){ // シート内で一番セル数の多いデータ塊
  const seen={}; let best=null;
  for(const a in sheet().cells){
    const cl=sheet().cells[a]; if(cl.v==null||cl.v===''||seen[a]) continue;
    const p=parseAddr(a);
    const rg=currentRegion(p.r,p.c);
    let cnt=0;
    for(let r=rg.r1;r<=rg.r2;r++) for(let c=rg.c1;c<=rg.c2;c++){
      const k=addrOf(r,c); seen[k]=1;
      const kc=sheet().cells[k]; if(kc&&kc.v!=null&&kc.v!=='') cnt++;
    }
    if(!best||cnt>best.cnt) best={rg,cnt};
  }
  return best? best.rg : usedRange();
}
function exportRange(){
  // 選択が複数セルならそれ／単一ならカーソル周辺の塊／孤立セル上なら一番大きい塊
  const s=selRange();
  if(!(s.r1===s.r2&&s.c1===s.c2)) return s;
  const rg=currentRegion(cur.r,cur.c);
  return (rg.r1===rg.r2&&rg.c1===rg.c2)? largestRegion() : rg;
}
function csvEsc(v){ return /[",\n]/.test(v)? '"'+v.replace(/"/g,'""')+'"' : v; }
function buildCSV(){
  const u=usedRange(); const lines=[];
  for(let r=u.r1;r<=u.r2;r++){ const row=[];
    for(let c=u.c1;c<=u.c2;c++) row.push(csvEsc(displayOf(addrOf(r,c))));
    lines.push(row.join(',')); }
  return lines.join('\n');
}
// ==== Excel 書き出し：全シートを色・罫線つきで（SpreadsheetML 2003・外部ライブラリなし）====
//   各タブを正式な <Worksheet> として定義するため、タブを押すと中身が出る（HTMLテーブル方式は
//   Excelが表を1枚目に積んでタブが空になるため不採用）。塗り(section/header)・階層罫線(major/middle)・
//   太字・揃え・折り返し・列幅を viewer の見た目のまま出す。
const XLS_FILL={section:'#DBE7F3',header:'#EEF3F8'};   // .fill-section / .fill-header と揃える
const XLS_H={l:'Left',c:'Center',r:'Right'};
const XLS_V={t:'Top',m:'Center',b:'Bottom'};
const XLS_NUMFMT={num:'#,##0',dec2:'#,##0.00'};        // 数として出す書式のみ（¥/%/日付は表示文字で出す）
function usedRangeOf(s){
  let r2=0,c2=0,found=false;
  for(const a in s.cells){ if(s.cells[a].v==null)continue;
    const p=parseAddr(a); if(!p)continue; r2=Math.max(r2,p.r); c2=Math.max(c2,p.c); found=true; }
  return {r1:0,c1:0,r2,c2,found};
}
function displayOfIn(si,a){ // displayOf のシート指定版（アクティブ以外も出せる）
  const s=doc.sheets[si], v=vals[si+'!'+a];
  if(v==null||v==='') return '';
  if(isErr(v)) return v.e;
  if(typeof v==='number'){ const c=fmtCell(s,a);
    let fmt=c&&c.fmt;
    if(!fmt&&c&&c.v&&c.v[0]!=='='){
      if(DATE_RE.test(c.v)) fmt='date';
      else if(c.v.indexOf('¥')>=0) fmt='yen';
      else if(/%\s*$/.test(c.v)) fmt='pct';
    }
    return fmtNum(v,fmt); }
  return String(v);
}
function xlsSheetName(name){
  return (String(name||'シート').replace(/[\[\]:*?\/\\]/g,'_').slice(0,31))||'シート';
}
function xmlEsc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;').replace(/\r/g,'').replace(/\n/g,'&#10;'); }
const XLSX_FORMATS={...XLS_NUMFMT, raw:'0', int:'#,##0', date:'yyyy-mm-dd', pct:'0.0%', yen:'"¥"#,##0;-"¥"#,##0'};
const XLSX_ERRORS={'#DIV/0!':0x07,'#VALUE!':0x0f,'#REF!':0x17,'#NAME?':0x1d,'#NUM!':0x24,'#N/A':0x2a};

function xlsxSheetNames(){
  const used=new Set(['history']); // Excel reserves History for its change log.
  return doc.sheets.map(sh=>{
    const base=xlsSheetName(sh.name).replace(/^'+|'+$/g,'')||'シート';
    let name=base;
    for(let n=2;used.has(name.toLowerCase());n++){
      const suffix='_'+n;
      name=base.slice(0,31-suffix.length)+suffix;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

function xlsxFormula(raw,names){
  const body=raw.slice(1);
  // Tokens in quoted sheet names and string literals are not function calls.
  const code=body.replace(/"(?:[^"]|"")*"|'[^']*'!/g,token=>token[0]==="'"?'S!':'');
  if(code.includes('"')||!xlsxFormulaSupported(code))return null;
  if(!astCache.has(raw)){
    if(!code.includes('#REF!'))return null;
    // CalcKit immediately raises #REF! when parsing a deleted reference.
    try{parseFormula(mapOutsideQuotes(body,part=>part.replace(/#REF!/g,'A1')));}
    catch(_){return null;}
  }
  return mapOutsideQuotes(body,part=>part.replace(
    /('[^']*'|[\w.$\u00C0-\uFFFF]+)!(\$?[A-Z]+\$?\d+)|\b(IFS|CONCAT|DAYS|XLOOKUP|TEXTJOIN|MAXIFS|MINIFS|SWITCH|IFNA|STDEV\.[SP]|VAR\.[SP]|RANK\.EQ|PERCENTILE\.INC|QUARTILE\.INC)(?=\s*\()/gi,
    (_,sheetName,address,newFunction)=>{
      if(newFunction)return '_xlfn.'+newFunction.toUpperCase();
      const from=sheetName.replace(/^'|'$/g,'');
      const index=sheetIdx(from);
      if(index<0)return '#REF!';
      const to=names[index];
      if(to===from)return sheetName+'!'+address;
      return "'"+to.replace(/'/g,"''")+"'!"+address;
    }));
}

function exportXlsx(split){ // split=結合をほどく
  if(!window.XLSX)throw new Error('同梱のExcelライブラリを読み込めませんでした');
  recalc();
  const book=XLSX.utils.book_new(), names=xlsxSheetNames(), zs=doc.sheets.map(()=>({}));
  let textFormulas=0;
  doc.sheets.forEach((sh,si)=>{
    const used=usedRangeOf(sh), fills=exportFills(si,split); (sh.merges||[]).forEach(g=>{ used.r2=Math.max(used.r2,g.r2); used.c2=Math.max(used.c2,g.c2); }); const ws={'!ref':'A1:'+addrOf(used.r2,used.c2)};
    if(sh.merges&&!split) ws['!merges']=sh.merges.map(g=>({s:{r:g.r1,c:g.c1},e:{r:g.r2,c:g.c2}}));   // 結合の下にも値を入れておくと、Excelの SUMIF なども全部の行を拾う
    const put=Object.entries(sh.cells).filter(x=>!fills.has(x[0])); fills.forEach((m,a)=>{ const src=sh.cells[m]; put.push([a,{...src,v:/^=/.test(src.v)? '='+m.replace(/([A-Z]+)(\d+)/,'$$$1$$$2') : src.v}]); });
    for(const [addr,c] of put){
      if(c.v==null||!parseAddr(addr))continue;
      const raw=String(c.v), v=vals[si+'!'+addr];
      let out;
      if(isErr(v))out={t:'e',v:XLSX_ERRORS[v.e]??0x0f};
      else if(typeof v==='number')out=Number.isFinite(v)?{t:'n',v}:{t:'e',v:0x24};
      else out={t:'s',v:String(v??'')};
      let fmt=c.fmt;
      if(raw.startsWith('=')){
        // Keep malformed formulas readable without writing invalid workbook XML.
        const formula=xlsxFormula(raw,names);
        if(formula===null){
          out={t:'s',v:raw};
          textFormulas++;
        }else out.f=formula;
      }else if(!fmt&&out.t==='n'){
        if(parseDateRaw(raw)!=null)fmt='date';
        else if(raw.includes('¥'))fmt='yen';
        else if(raw.trimEnd().endsWith('%'))fmt='pct';
      }
      if(XLSX_FORMATS[fmt]){ out.z=XLSX_FORMATS[fmt]; zs[si][addr]=out.z; }
      ws[addr]=out;
    }
    ws['!cols']=[];
    for(const [col,px] of Object.entries(sh.colW||{}))ws['!cols'][col]={wpx:px};
    ws['!rows']=[];
    for(const [row,px] of Object.entries(sh.rowH||{}))ws['!rows'][row]={hpt:px*0.75};
    if(sh.filter){
      const f=sh.filter;
      ws['!autofilter']={ref:addrOf(f.r,f.c1)+':'+addrOf(f.r2,f.c2)};
    }
    XLSX.utils.book_append_sheet(book,ws,names[si]);
  });
  let bytes=XLSX.write(book,{type:'array',bookType:'xlsx',compression:true}), plain=false;
  try{ bytes=styleBook(bytes,zs,split); }catch(e){ plain=true; console.warn(e); }   // 見た目が書けなくても、値と数式は渡す
  download((doc.name||'CalcKit')+'.xlsx',bytes,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  if(plain)toast('太字や塗りを書き込めなかったので、値と数式だけを保存しました');
  if(textFormulas)toast('解釈できない式 '+textFormulas+' 件は文字として保存しました');
}

function exportXls(){ // 全シートを色・罫線つきExcelへ（SpreadsheetML 2003）
  recalc();
  const styleXml=[], styleMap=new Map(); let styleN=0;
  function styleId(c,numFmt){
    const key=[c.fill||'',c.bold?1:0,c.align||'',c.valign||'',c.wrap?1:0,c.borderTop||'',numFmt||''].join('|');
    let id=styleMap.get(key); if(id) return id;
    id='s'+(styleN++); styleMap.set(key,id);
    const ver=XLS_V[c.valign]||'Center', hor=XLS_H[c.align];
    let s='<Style ss:ID="'+id+'"><Alignment ss:Vertical="'+ver+'"'
      +(hor?' ss:Horizontal="'+hor+'"':'')+(c.wrap?' ss:WrapText="1"':'')+'/><Borders>'
      +'<Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="0.5" ss:Color="#E2E8F0"/>'
      +'<Border ss:Position="Left" ss:LineStyle="Continuous" ss:Weight="0.5" ss:Color="#E2E8F0"/>'
      +'<Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="0.5" ss:Color="#E2E8F0"/>';
    if(c.borderTop==='major') s+='<Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="2" ss:Color="#21537F"/>';
    else if(c.borderTop==='middle') s+='<Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1.5" ss:Color="#718096"/>';
    else s+='<Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="0.5" ss:Color="#E2E8F0"/>';
    s+='</Borders><Font ss:Color="#1E293B"'+((c.bold||c.fill)?' ss:Bold="1"':'')+'/>';
    const fill=c.fill&&XLS_FILL[c.fill];
    if(fill) s+='<Interior ss:Color="'+fill+'" ss:Pattern="Solid"/>';
    if(numFmt) s+='<NumberFormat ss:Format="'+numFmt+'"/>';
    s+='</Style>'; styleXml.push(s); return id;
  }
  const used=new Set(); let sheetsXml='';
  doc.sheets.forEach((sh,si)=>{
    let nm=xlsSheetName(sh.name), base=nm, i=2;
    while(used.has(nm)){ nm=base.slice(0,28)+'_'+i; i++; } used.add(nm);
    const u=usedRangeOf(sh); (sh.merges||[]).forEach(g=>{ u.r2=Math.max(u.r2,g.r2); u.c2=Math.max(u.c2,g.c2); });
    let cols='';
    for(let c=u.c1;c<=u.c2;c++){ const w=(sh.colW&&sh.colW[c])?Math.round(sh.colW[c]*0.75):68;
      cols+='<Column ss:Width="'+w+'"/>'; }
    let rowsXml='';
    for(let r=u.r1;r<=u.r2;r++){
      let cells='';
      for(let c=u.c1;c<=u.c2;c++){
        const a=addrOf(r,c), cell=sh.cells[a]||{}, v=vals[si+'!'+a], mg=mergeAt(sh,a); if(mg&&isCovered(sh,a)) continue;
        // 数として出せるのは fmt無し/num/dec2 の数値だけ。¥/%/日付・式は表示文字で出す（見た目一致）
        let numFmt=null, type='String', data='';
        const plainNum=(typeof v==='number')&&!(cell.v&&cell.v[0]==='=')
          &&(!cell.fmt||cell.fmt==='num'||cell.fmt==='dec2')
          &&!(cell.v&&(DATE_RE.test(cell.v)||cell.v.indexOf('¥')>=0||/%\s*$/.test(cell.v)));
        if(plainNum){ type='Number'; data=String(v); numFmt=XLS_NUMFMT[cell.fmt]||null; }
        else if(v!=null&&v!==''){ data=xmlEsc(displayOfIn(si,a)); }
        const id=styleId(cell,numFmt);
        cells+='<Cell'+(sh.merges?' ss:Index="'+(c-u.c1+1)+'"':'')+(mg?(mg.c2>mg.c1?' ss:MergeAcross="'+(mg.c2-mg.c1)+'"':'')+(mg.r2>mg.r1?' ss:MergeDown="'+(mg.r2-mg.r1)+'"':''):'')+' ss:StyleID="'+id+'"><Data ss:Type="'+type+'">'+data+'</Data></Cell>';
      }
      rowsXml+='<Row>'+cells+'</Row>';
    }
    sheetsXml+='<Worksheet ss:Name="'+xmlEsc(nm)+'"><Table>'+cols+rowsXml+'</Table></Worksheet>';
  });
  const xml='<?xml version="1.0" encoding="UTF-8"?>\n<?mso-application progid="Excel.Sheet"?>\n'
    +'<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"'
    +' xmlns:o="urn:schemas-microsoft-com:office:office"'
    +' xmlns:x="urn:schemas-microsoft-com:office:excel"'
    +' xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"'
    +' xmlns:html="http://www.w3.org/TR/REC-html40"><Styles>'
    +'<Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Center"/>'
    +'<Font ss:Color="#1E293B"/></Style>'+styleXml.join('')+'</Styles>'
    +sheetsXml+'</Workbook>';
  download((doc.name||'CalcKit')+'.xls', xml, 'application/vnd.ms-excel');
}
function escHtml(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function importCSVText(text,name){
  pushUndo();
  doc=newDoc(name||'読み込みシート');
  const rows=parseCSV(text,true);
  sheet().rows=Math.max(50,rows.length+10); sheet().cols=Math.max(26,Math.max(0,...rows.slice(0,200).map(r=>r.length))+4);
  for(let r=0;r<rows.length;r++) for(let c=0;c<rows[r].length;c++)
    if(rows[r][c]!=='') setRaw(addrOf(r,c),rows[r][c]);
  astCache.clear(); recalc(); buildGrid(); setName(doc.name); markDirty();
}
function parseCSVLine(line){
  const out=[]; let i=0,cur='',q=false;
  while(i<line.length){ const ch=line[i];
    if(q){ if(ch==='"'){ if(line[i+1]==='"'){cur+='"';i++;} else q=false; } else cur+=ch; }
    else if(ch==='"') q=true;
    else if(ch===','){ out.push(cur); cur=''; }
    else cur+=ch;
    i++; }
  out.push(cur); return out;
}

// ==== .xlsx 読み込み（SheetJS・外部へ送らない・file://で動く）====
//   全シートをタブに取り込み、値・式（CalcKitが持つ関数のみ生きた式／無理な式は値）・
//   日付（Excelシリアル→YYYY-MM-DD）・列幅を入れる。正本は引き続き .calc.json。
// 計算側の表から作る（別の一覧を手で持つと、関数を足した時に取り込みだけ古いまま残る）
const CK_FUNCS=new Set([...Object.keys(FUNCS),...Object.keys(SPECIAL_FUNCS),'IF','SUMIF','COUNTIF','VLOOKUP','HLOOKUP']);
function xlsxFormulaSupported(f){
  // 関数名（識別子の直後が「(」）を洗い出し、全部CalcKitが持つ関数か
  const names=f.toUpperCase().match(/[A-Z][A-Z0-9_.]*(?=\s*\()/g)||[];
  for(const n of names){ if(!CK_FUNCS.has(n)) return false; }
  if(/[\[\]{}]/.test(f)) return false;   // 構造化参照・配列数式は非対応→値に落とす
  return true;
}
function xlsxCellRaw(cell){ // 式でないセルの値→CalcKitの生入力文字列
  const t=cell.t;
  if(t==='n'){
    if(cell.z && window.XLSX && XLSX.SSF && XLSX.SSF.is_date(cell.z) && isFinite(cell.v))
      return serialToYMD(cell.v);        // 日付書式の数値→YYYY-MM-DD
    return String(cell.v);
  }
  if(t==='b') return cell.v? 'TRUE':'FALSE';
  if(t==='e') return cell.w||'#VALUE!';
  if(t==='d'){ const d=cell.v;           // cellDates:false では来ない想定の保険
    return (d instanceof Date)? d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0')
      +'-'+String(d.getUTCDate()).padStart(2,'0') : String(cell.w||cell.v||''); }
  return cell.w!=null? String(cell.w) : (cell.v!=null? String(cell.v):'');
}
function importXlsxArrayBuffer(name,buf,deferEnrich){
  if(READONLY)return false;
  if(typeof window.XLSX==='undefined'){ alert('xlsxライブラリ（xlsx.full.min.js）が読み込めていません'); return false; }
  let wb;
  try{ wb=XLSX.read(new Uint8Array(buf),{type:'array',cellFormula:true,cellNF:true,cellStyles:true,cellDates:false}); }
  catch(e){ alert('xlsxを読み込めません: '+(e&&e.message||e)); return false; }
  pushUndo();
  const base=String(name||'book').replace(/\.(xlsx|xlsm|xlsb)$/i,'');
  const nd={name:base||'読み込みシート',active:0,sheets:[]};
  let nf=0,nk=0,nfmt=0,nfill=0,nmerge=0; const cached=[];
  (wb.SheetNames||[]).forEach(sn=>{
    const ws=wb.Sheets[sn]; if(!ws)return;
    const sh=newSheet(sn); let maxR=0,maxC=0;
    const ref=ws['!ref'];
    if(ref){
      const rng=XLSX.utils.decode_range(ref);
      maxR=rng.e.r; maxC=rng.e.c;
      for(let R=rng.s.r;R<=rng.e.r;R++) for(let C=rng.s.c;C<=rng.e.c;C++){
        const cell=ws[XLSX.utils.encode_cell({r:R,c:C})]; if(!cell)continue;
        let raw;
        if(cell.f){
          const f=String(cell.f);
          if(xlsxFormulaSupported(f)){ raw='='+canonFormula(f); nf++; if(cell.t==='n'||cell.t==='s'||cell.t==='str') cached.push({si:nd.sheets.length,a:addrOf(R,C),excel:cell.v}); }
          else { raw=xlsxCellRaw(cell); nk++; }   // 無理な式は計算結果（値）に落とす
        }else raw=xlsxCellRaw(cell);
        if(raw==null||raw==='')continue;
        const co={v:raw};
        const fmt=xlsxFmtOf(cell); if(fmt){ co.fmt=fmt; nfmt++; }   // %・¥・桁区切り・小数・日付
        const bg=fillHexOf(cell); if(bg){ co.bg=bg; nfill++; }      // 塗り色（SheetJSが読める分）
        sh.cells[addrOf(R,C)]=co;
      }
    }
    sh.rows=Math.max(50,maxR+10); sh.cols=Math.max(26,maxC+4);
    const cols=ws['!cols'];
    if(Array.isArray(cols)) cols.forEach((w,ci)=>{ if(!w)return;
      let px=w.wpx!=null?w.wpx:(w.width!=null?Math.round(w.width*7):(w.wch!=null?Math.round(w.wch*7+5):null));
      if(px&&px>0) sh.colW[ci]=Math.round(px); });
    const mg=ws['!merges'];
    if(Array.isArray(mg)&&mg.length){ nmerge+=mg.length; sh.merges=mg.map(m=>({r1:m.s.r,c1:m.s.c,r2:m.e.r,c2:m.e.c})); sh.rows=Math.max(sh.rows,...sh.merges.map(m=>m.r2+2)); sh.cols=Math.max(sh.cols,...sh.merges.map(m=>m.c2+2)); }
    nd.sheets.push(sh);
  });
  if(!nd.sheets.length) nd.sheets.push(newSheet('シート1'));
  doc=nd; tidyMerges(); astCache.clear(); recalc(); buildGrid(); setName(doc.name);
  const mdiff=nmerge? mergeDiffs(cached) : [];
  clearSaveTarget();           // 正本は .calc.json。xlsxには書き戻さない（次の保存で保存先を選ぶ）
  markDirty();
  lastImport={sheets:nd.sheets.length,formulas:nf,valued:nk,fmts:nfmt,fills:nfill,merges:nmerge,mergeChanged:mdiff.map(x=>({cell:nd.sheets[x.si].name+'!'+x.a,excel:x.excel,now:x.now}))};
  const msg='xlsxから取り込んだ（シート'+nd.sheets.length+'・式'+nf
    +(nk?'・計算結果に置き換えた式'+nk:'')+'・書式'+nfmt
    +(nmerge?'・結合'+nmerge:'')+'）';
  setSaveStatus(msg); toast(msg);
  if(mdiff.length) showMergeDiffs(mdiff);
  if(!deferEnrich) enrichXlsxStyles(buf);   // 太字・文字色・横位置を zip から後追いで補う（非同期）
  return true;
}

// ==== シート（タブ）操作 ====
function uniqueSheetName(base){
  let n=base,k=2;
  while(sheetIdx(n)>=0){ n=base+'('+k+')'; k++; }
  return n;
}
function switchSheet(i){
  if(i<0||i>=doc.sheets.length||i===doc.active) return;
  if(editing) endEdit(true);
  doc.active=i; cur={r:0,c:0}; selA=null;
  buildGrid(); markDirty();
}
function addSheet(){
  if(READONLY||REVIEW)return false;
  pushUndo();
  doc.sheets.push(newSheet(uniqueSheetName('シート'+(doc.sheets.length+1))));
  doc.active=doc.sheets.length-1; cur={r:0,c:0}; selA=null;
  recalc(); buildGrid(); markDirty();
}
function renameSheet(i,name){
  if(READONLY)return false;
  name=String(name||'').trim();
  if(!name||name.includes('!')||name.includes("'")) return false;
  if(sheetIdx(name)>=0&&sheetIdx(name)!==i) return false;
  pushUndo();
  const old=doc.sheets[i].name;
  doc.sheets[i].name=name; renamePlans(old,name);
  // 全シートの式のシート参照を書き換え（旧名!A1 / '旧名'!A1 の両形）
  const needQuote=/[^A-Za-z0-9_.\u00C0-\uFFFF]/.test(name);
  const nn=needQuote? "'"+name+"'" : name;
  for(const s of doc.sheets) for(const a in s.cells){
    const c=s.cells[a];
    if(c.v&&c.v[0]==='='){
      c.v=c.v.split("'"+old+"'!").join(nn+'!').split(old+'!').join(nn+'!');
    }
  }
  astCache.clear(); recalc(); buildGrid(); markDirty();
  return true;
}
function deleteSheet(i){
  if(READONLY)return false;
  if(doc.sheets.length<=1) return false;
  pushUndo();
  doc.sheets.splice(i,1);
  if(doc.active>=doc.sheets.length) doc.active=doc.sheets.length-1;
  cur={r:0,c:0}; selA=null;
  astCache.clear(); recalc(); buildGrid(); markDirty();  // 参照は評価時に#REF!
  return true;
}
function dupSheet(i){
  if(READONLY||REVIEW)return false;
  pushUndo();
  const src=doc.sheets[i];
  const cp=JSON.parse(JSON.stringify(src));
  cp.name=uniqueSheetName(src.name+'のコピー');
  doc.sheets.splice(i+1,0,cp);
  doc.active=i+1; cur={r:0,c:0}; selA=null;
  recalc(); buildGrid(); markDirty();
}
function renderTabs(){
  const el=$('tabs'); if(!el) return;
  const kk=$('fkakei'); if(kk) kk.hidden=!kakeiLog();
  el.innerHTML='';
  doc.sheets.forEach((s,i)=>{
    const b=document.createElement('button');
    b.className='tab'+(i===doc.active?' on':'');
    b.textContent=s.name;
    b.title=READONLY?'クリックで切替':'クリックで切替／ダブルクリックで名前変更／右クリックで複製・削除';
    b.onclick=()=>switchSheet(i);
    if(!(READONLY||REVIEW)){
      b.ondblclick=()=>{ const n=prompt('シート名',s.name); if(n!=null&&!renameSheet(i,n)&&n.trim()!==s.name)
        alert('その名前は使えません（重複か、!と\'は不可）'); };
      b.oncontextmenu=e=>{ e.preventDefault();
        showCtx(e.clientX,e.clientY,[
          {label:'名前を変更',fn:()=>b.ondblclick()},
          {label:'複製',fn:()=>dupSheet(i)},'-',
          {label:`「${s.name}」を削除`,fn:()=>{ if(doc.sheets.length<=1){alert('最後のシートは削除できません');return;}
            if(confirm(`シート「${s.name}」を削除しますか？（参照している式は#REF!になります）`)) deleteSheet(i); }}]); };
    }
    el.appendChild(b);
  });
  if(!(READONLY||REVIEW)){
    const add=document.createElement('button');
    add.className='tab tab-add'; add.textContent='＋'; add.title='シートを追加';
    add.onclick=addSheet;
    el.appendChild(add);
  }
}

// ==== テンプレート ====
function loadTemplate(id){
  if(READONLY||REVIEW)return false;
  pushUndo();
  if(id==='blank'){ doc=newDoc('新しいシート'); }
  else if(id==='cost') doc=tmplCost();
  else if(id==='subsc') doc=tmplSubsc();
  else if(id==='kakei') doc=tmplKakei();
  else doc=tmplPL();
  astCache.clear(); recalc(); buildGrid(); setName(doc.name);
  cur={r:0,c:0}; selA=null; paintSel(); markDirty();
}
function tset(d,a,v,o){ d.cells[a]={v:String(v),...(o||{})}; }
function wrapDoc(name,sheets){ return {name,sheets,active:0}; }
function tmplCost(){ // 工数計算: レベルはプルダウン→単価は単価表からVLOOKUP
  const d=newSheet('工数',30,12);
  d.colW={0:140,1:70,2:110,3:80,4:80,5:60,6:130,7:30,8:70,9:110};
  tset(d,'A1','工数・費用計算（金額 = 時給単価 × 40h × 稼働週 × 稼働率 × 人数）',{bold:1});
  ['役割','レベル','時給単価','稼働率','稼働週','人数','金額'].forEach((h,i)=>tset(d,addrOf(2,i),h,{bold:1}));
  // 単価表（I3:J7）。改定はここを1か所直すだけ
  tset(d,'I3','レベル',{bold:1}); tset(d,'J3','時給単価（入力）',{bold:1});
  [['区分A',0],['区分B',0],['区分C',0],['区分D',0]].forEach((rw,i)=>{
    tset(d,'I'+(4+i),rw[0]); tset(d,'J'+(4+i),rw[1],{fmt:'yen'});
  });
  const LEVELS=['区分A','区分B','区分C','区分D'];
  const rows=[['リード','区分A',0.5,12,1],['メンバー','区分B',1,12,2],['メンバー','区分C',1,12,1]];
  rows.forEach((rw,i)=>{ const r=4+i;   // 表示行番号
    tset(d,'A'+r,rw[0]);
    tset(d,'B'+r,rw[1],{opts:LEVELS,align:'c'});
    tset(d,'C'+r,`=VLOOKUP(B${r},$I$4:$J$7,2,0)`,{fmt:'yen'});
    tset(d,'D'+r,rw[2],{fmt:'pct'});
    tset(d,'E'+r,rw[3]);
    tset(d,'F'+r,rw[4]);
    tset(d,'G'+r,`=C${r}*40*E${r}*D${r}*F${r}`,{fmt:'yen'});
  });
  tset(d,'A8','合計',{bold:1});
  tset(d,'G8','=SUM(G4:G6)',{bold:1,fmt:'yen'});
  tset(d,'A10','合計工数（人週）'); tset(d,'B10','=E4*D4*F4+E5*D5*F5+E6*D6*F6',{fmt:'dec2'});
  tset(d,'A11','人月換算（4.33週/月）'); tset(d,'B11','=B10/4.33',{fmt:'dec2'});
  return wrapDoc('工数計算',[d]);
}
function tmplSubsc(){ // サブスクの収支（数字はすべて架空）。前提はB列の上だけ。表の式に数字を埋め込まない＝逆算で全部動かせる
  const N=24, d=newSheet('サブスク収支',46,N+2); d.colW={0:250}; for(let c=1;c<=N+1;c++) d.colW[c]=112; d.freeze={r:0,c:1};
  const last=colName(N), span=r=>`B${r}:${last}${r}`;
  tset(d,'A1','サブスクの収支計画（見本・架空）',{bold:1});
  tset(d,'A3','前提（ここを変える）',{bold:1,fill:'section'}); tset(d,'F3','わかること',{bold:1,fill:'section'}); for(const c of 'BCDEGHI') d.cells[c+'3']={fill:'section'};
  [['月額料金',980,'yen','税抜き'],['最初の会員数',30,null,'始めた時点の人数'],['毎月の新規（1か月目）',60,null,'人'],['新規の伸び（毎月）','3%','pct','0%なら毎月同じ'],['解約率（毎月）','5%','pct','月初の会員のうち辞める割合'],
   ['決済の手数料','3.6%','pct','売上に対して'],['1人あたりの費用（月）',80,'yen','サーバー・サポートなど'],['固定費（月）',180000,'yen','人件費・家賃・ツール'],['広告費（月）',100000,'yen','新規を集める費用'],['始める前の費用',1200000,'yen','開発・準備。1か月目に計上']]
   .forEach((x,i)=>{ tset(d,'A'+(4+i),x[0]); tset(d,'B'+(4+i),x[1],x[2]?{fmt:x[2]}:{}); tset(d,'C'+(4+i),x[3]); });
  [['1人あたりの粗利（月）','=B4*(1-B9)-B10','yen'],['平均で続く月数','=IF(B8=0,0,1/B8)','dec2'],['1人が辞めるまでの粗利（LTV）','=IF(B8=0,0,I4/B8)','yen'],['1人を集める広告費（CAC）','=IF(B6=0,0,B12/B6)','yen'],
   ['LTV ÷ CAC（3以上が一つの目安）','=IF(I7=0,0,I6/I7)','dec2'],['広告費を取り戻す月数','=IF(I4<=0,"取り戻せない",I7/I4)','dec2'],['黒字に必要な会員数','=IF(I4<=0,"黒字にならない",ROUNDUP((B11+B12)/I4,0))','num'],
   ['はじめて黒字になる月',`=IFERROR(INDEX(${span(16)},MATCH(1,${span(32)},0)),"${N}か月では届かない")`,null],['始める前の費用を取り戻す月',`=IFERROR(INDEX(${span(16)},MATCH(1,${span(33)},0)),"${N}か月では届かない")`,null],[`${N}か月の利益の合計`,`=${last}30`,'yen']]
   .forEach((x,i)=>{ tset(d,'F'+(4+i),x[0]); tset(d,'I'+(4+i),x[1],{...(x[2]?{fmt:x[2]}:{}),bold:1,align:'r'}); });
  ['月ごとの動き','月初の会員数','新規','解約','月末の会員数','売上',null,'決済の手数料','会員ごとの費用','固定費','広告費','始める前の費用','費用の合計','利益','利益の累計',null,'単月が黒字（1=はい）','累計が黒字（1=はい）'].forEach((t,i)=>{ if(t) tset(d,'A'+(16+i),t,i===0||[4,5,12,13,14].includes(i)?{bold:1}:{}); });
  d.cells.A16.fill='header';
  for(let i=1;i<=N;i++){ const L=colName(i), P=colName(i-1), y={fmt:'yen'}, n={fmt:'num'}, b={bold:1};
    tset(d,L+16,i+'か月目',{bold:1,fill:'header',align:'r'});
    tset(d,L+17,i===1?'=$B$5':`=${P}20`,n); tset(d,L+18,i===1?'=$B$6':`=$B$6*(1+$B$7)^${i-1}`,n); tset(d,L+19,`=${L}17*$B$8`,n); tset(d,L+20,`=${L}17+${L}18-${L}19`,{...n,...b});
    tset(d,L+21,`=(${L}17+${L}20)/2*$B$4`,{...y,...b}); tset(d,L+23,`=${L}21*$B$9`,y); tset(d,L+24,`=(${L}17+${L}20)/2*$B$10`,y); tset(d,L+25,'=$B$11',y); tset(d,L+26,'=$B$12',y); if(i===1) tset(d,L+27,'=$B$13',y);
    tset(d,L+28,`=SUM(${L}23:${L}27)`,{...y,...b}); tset(d,L+29,`=${L}21-${L}28`,{...y,...b}); tset(d,L+30,i===1?`=${L}29`:`=${P}30+${L}29`,{...y,...b});
    tset(d,L+32,`=IF(${L}29>=0,1,0)`); tset(d,L+33,`=IF(${L}30>=0,1,0)`); }
  for(const r of [17,18,19,20]) for(let i=1;i<=N;i++) d.cells[colName(i)+r].fmt='int';
  d.condfmt=[{kind:'cell',range:{r1:28,c1:1,r2:29,c2:N},op:'<=',v1:-0.5,color:'#b91c1c'}];
  tset(d,'A35','売上は、月初と月末の会員数の平均に月額料金を掛けています。税金と、売上が入金されるまでの時間差は入れていません。');
  return {...wrapDoc('サブスク収支（見本・架空）',[d]),plans:{targets:['I13','I11','I10','I8','Y20'].map(a=>'サブスク収支!'+a)}};
}
// ==== 家計簿: 今月 / 年間 / 明細 / 分類ルール ====
const KAKEI_IN=['給与','その他の収入'], KAKEI_OUT=['食費','外食','日用品','住まい','水道光熱','通信・サブスク','交通・車','医療','教育','趣味・娯楽','衣服・美容','特別費'], KAKEI_SKIP='集計しない', KAKEI_CATS=[...KAKEI_OUT,...KAKEI_IN,KAKEI_SKIP,'未分類'], KAKEI_LAST=3000;
function kakeiLog(){ const i=sheetIdx('明細'), j=sheetIdx('分類ルール'); return i>=0&&j>=0? {i,j} : null; }
function kakeiRow(s,r,x){ tset(s,'A'+r,x[0]); tset(s,'B'+r,x[1]); tset(s,'C'+r,x[2],{opts:KAKEI_CATS}); tset(s,'D'+r,x[3],{fmt:'yen'}); }
function tmplKakei(){
  const m=newSheet('今月',30,9), y=newSheet('年間',30,16), s=newSheet('明細',80,6), k=newSheet('分類ルール',60,4), L=KAKEI_LAST;
  const sum=(cat,a,b)=>`SUMIFS(明細!$D$2:$D$${L},`+(cat?`明細!$C$2:$C$${L},${cat},`:'')+`明細!$A$2:$A$${L},">="&${a},明細!$A$2:$A$${L},"<"&${b})`;
  const M0='DATE($B$2,$B$3,1)', M1='EDATE(DATE($B$2,$B$3,1),1)', P0='EDATE(DATE($B$2,$B$3,1),-1)', nOut=KAKEI_OUT.length, r0=13, rU=r0+nOut, rT=rU+1;   // 費目13〜、未分類、合計
  m.colW={0:250,1:120,2:120,3:120,4:90,5:120,6:130};
  tset(m,'A1','家計簿（見本・架空）',{bold:1});
  tset(m,'A2','見る年'); tset(m,'B2',2027,{fmt:'raw'}); tset(m,'A3','見る月'); tset(m,'B3',3,{opts:['1','2','3','4','5','6','7','8','9','10','11','12']}); tset(m,'A4','収入の見込み（月）'); tset(m,'B4',320000,{fmt:'yen'});
  tset(m,'A6','今月の収入'); tset(m,'B6','='+KAKEI_IN.map(c=>sum(`"${c}"`,M0,M1)).join('+'),{fmt:'yen',bold:1});
  tset(m,'A7','今月の支出'); tset(m,'B7',`=C${rT}`,{fmt:'yen',bold:1}); tset(m,'A8','今月の残り'); tset(m,'B8','=B6-B7',{fmt:'yen',bold:1});
  tset(m,'A9','予算の残り'); tset(m,'B9',`=D${rT}`,{fmt:'yen',bold:1});
  tset(m,'A10','予算どおりなら1年で貯まる額'); tset(m,'B10',`=(B4-B${rT})*12`,{fmt:'yen',bold:1});
  ['費目','予算（月）','使った額','残り','割合','先月','先月との差'].forEach((t,i)=>tset(m,addrOf(11,i),t,{bold:1,fill:'header',...(i?{align:'r'}:{})}));
  const bud=[50000,18000,10000,90000,20000,14000,12000,5000,8000,15000,10000,10000];
  for(let i=0;i<=nOut;i++){ const r=r0+i, un=i===nOut; tset(m,'A'+r,un?'未分類':KAKEI_OUT[i]); if(!un) tset(m,'B'+r,bud[i],{fmt:'yen'});
    const rest=(a,b,c)=>`=${sum('',a,b)}-${[...KAKEI_IN,KAKEI_SKIP].map(x=>sum(`"${x}"`,a,b)).join('-')}-SUM(${c}${r0}:${c}${rU-1})`;   // 費目が空や書き間違いの行も、ここに必ず出る
    tset(m,'C'+r,un?rest(M0,M1,'C'):'='+sum('$A'+r,M0,M1),{fmt:'yen'}); tset(m,'F'+r,un?rest(P0,M0,'F'):'='+sum('$A'+r,P0,M0),{fmt:'yen'});
    if(!un){ tset(m,'D'+r,`=B${r}-C${r}`,{fmt:'yen'}); tset(m,'E'+r,`=IF(B${r}=0,0,C${r}/B${r})`,{fmt:'pct'}); } tset(m,'G'+r,`=C${r}-F${r}`,{fmt:'yen'}); }
  tset(m,'A'+rT,'支出の合計',{bold:1}); for(const c of 'BCF') tset(m,c+rT,`=SUM(${c}${r0}:${c}${rU})`,{fmt:'yen',bold:1}); tset(m,'D'+rT,`=B${rT}-C${rT}`,{fmt:'yen',bold:1}); tset(m,'E'+rT,`=IF(B${rT}=0,0,C${rT}/B${rT})`,{fmt:'pct',bold:1}); tset(m,'G'+rT,`=C${rT}-F${rT}`,{fmt:'yen',bold:1});
  m.condfmt=[{kind:'cell',range:{r1:r0-1,c1:4,r2:rT-1,c2:4},op:'>=',v1:0.8,bg:'#fdf0c4'},{kind:'cell',range:{r1:r0-1,c1:4,r2:rT-1,c2:4},op:'>=',v1:1.0001,bg:'#fbd5d5',color:'#9b1c1c',bold:1}];
  // 年間
  y.colW={0:150}; for(let c=1;c<=14;c++) y.colW[c]=104; y.freeze={r:0,c:1};
  tset(y,'A1','=今月!B2&"年の家計"',{bold:1}); ['費目',...Array.from({length:12},(_,i)=>(i+1)+'月'),'合計','月平均'].forEach((t,i)=>tset(y,addrOf(2,i),t,{bold:1,fill:'header',...(i?{align:'r'}:{})}));
  const yr=(r,name,f,o)=>{ tset(y,'A'+r,name,o); for(let i=1;i<=12;i++) tset(y,colName(i)+r,f(colName(i),i),{fmt:'yen',...o}); tset(y,'N'+r,`=SUM(B${r}:M${r})`,{fmt:'yen',...o}); tset(y,'O'+r,`=IF(COUNTIF($B$22:$M$22,">0")=0,0,N${r}/COUNTIF($B$22:$M$22,">0"))`,{fmt:'yen',...o}); };
  const D=i=>[`DATE(今月!$B$2,${i},1)`,`DATE(今月!$B$2,${i+1},1)`], b={bold:1};
  KAKEI_IN.forEach((c,j)=>yr(4+j,c,(l,i)=>'='+sum('$A'+(4+j),...D(i)))); yr(6,'収入の合計',l=>`=SUM(${l}4:${l}5)`,b);
  KAKEI_OUT.forEach((c,j)=>yr(8+j,c,(l,i)=>'='+sum('$A'+(8+j),...D(i)))); yr(20,'未分類',(l,i)=>`=${sum('',...D(i))}-${sum('"'+KAKEI_SKIP+'"',...D(i))}-${l}6-SUM(${l}8:${l}19)`); yr(22,'支出の合計',l=>`=SUM(${l}8:${l}20)`,b); yr(23,'収支',l=>`=${l}6-${l}22`,b);
  tset(y,'A24','貯蓄率'); for(let i=1;i<=13;i++) tset(y,colName(i)+24,`=IF(${colName(i)}6=0,0,${colName(i)}23/${colName(i)}6)`,{fmt:'pct'});
  tset(y,'A25','収支の累計'); for(let i=1;i<=12;i++) tset(y,colName(i)+25,i===1?'=B23':`=${colName(i-1)}25+${colName(i)}23`,{fmt:'yen'});
  y.condfmt=[{kind:'cell',range:{r1:22,c1:1,r2:24,c2:14},op:'<=',v1:-0.0001,color:'#b91c1c'}];
  // 明細（見本）と分類ルール
  s.colW={0:120,1:280,2:150,3:120,4:220}; s.freeze={r:1,c:0}; s.sample=1;
  ['日付','内容','費目','金額','メモ'].forEach((t,i)=>tset(s,addrOf(0,i),t,{bold:1,fill:'header'}));
  const base=[[1,'家賃','住まい',88000],[2,'駅前スーパー','食費',6480],[4,'ドラッグストア','日用品',3120],[6,'カフェ','外食',1240],[8,'ガソリン','交通・車',5900],[9,'駅前スーパー','食費',8210],[11,'動画配信サービス','通信・サブスク',1490],[12,'携帯電話','通信・サブスク',6800],[14,'居酒屋','外食',4800],[15,'電気・ガス','水道光熱',14300],[16,'駅前スーパー','食費',7350],[18,'書店','趣味・娯楽',3960],[20,'クリニック','医療',2400],[23,'駅前スーパー','食費',9120],[25,'給与','給与',320000],[26,'オンライン講座','教育',7800],[27,'レストラン','外食',7600],[28,'コンビニ','食費',2150]];
  let r=2; for(const mo of [1,2,3]) base.forEach((x,i)=>{ const v=['給与','住まい','通信・サブスク','教育'].includes(x[2])? x[3] : Math.round(x[3]*(1+((mo*7+i*5)%9-4)*0.04)/10)*10; kakeiRow(s,r++,[`2027-0${mo}-${String(x[0]).padStart(2,'0')}`,x[1],x[2],v]); });
  kakeiRow(s,r++,['2027-03-21','家電量販店','特別費',24800]); kakeiRow(s,r++,['2027-03-22','○△商会','未分類',1980]);
  for(;r<=80;r++) s.cells['C'+r]={opts:KAKEI_CATS};
  k.colW={0:240,1:160,2:360}; k.freeze={r:1,c:0}; ['内容に含まれる言葉','費目'].forEach((t,i)=>tset(k,addrOf(0,i),t,{bold:1,fill:'header'})); tset(k,'C1','上にある言葉が優先。自由に足せます',{}); tset(k,'C2','カードの引き落としは、カードの明細と二重になるので数えない'); tset(k,'C3','自分の口座どうしの移動'); 
  [['カード',KAKEI_SKIP],['振替',KAKEI_SKIP],['給与','給与'],['給料','給与'],['家賃','住まい'],['スーパー','食費'],['コンビニ','食費'],['ドラッグ','日用品'],['薬局','医療'],['クリニック','医療'],['病院','医療'],['歯科','医療'],['カフェ','外食'],['珈琲','外食'],['レストラン','外食'],['居酒屋','外食'],['電気','水道光熱'],['電力','水道光熱'],['ガソリン','交通・車'],['ガス','水道光熱'],['水道','水道光熱'],['携帯','通信・サブスク'],['通信','通信・サブスク'],['配信','通信・サブスク'],['鉄道','交通・車'],['駐車','交通・車'],['高速道路','交通・車'],['講座','教育'],['書店','趣味・娯楽'],['美容','衣服・美容'],['クリーニング','衣服・美容']]
    .forEach((x,i)=>{ tset(k,'A'+(i+2),x[0]); tset(k,'B'+(i+2),x[1],{opts:KAKEI_CATS}); }); for(let i=33;i<=60;i++) k.cells['B'+i]={opts:KAKEI_CATS};
  return {...wrapDoc('家計簿（見本・架空）',[m,y,s,k]),plans:{targets:['今月!B10','今月!B9']}};
}
function kakeiRules(){ const q=kakeiLog(), o=[]; if(!q) return o; const c=doc.sheets[q.j].cells; for(let r=2;r<=doc.sheets[q.j].rows;r++){ const a=(c['A'+r]||{}).v, b=(c['B'+r]||{}).v; if(a&&b) o.push([foldText(a),b]); } return o; }
function foldText(t){ return String(t).normalize('NFKC').toLowerCase().replace(/\s+/g,'').replace(/[-‐−–—ｰ]/g,'ー'); }
function kakeiCat(text,rules){ const t=foldText(text), hit=rules.find(x=>t.includes(x[0])); return hit? hit[1] : '未分類'; }
function decodeText(buf){ // 銀行やカード会社のCSVは Shift_JIS が多い。UTF-8 として読めなければそちらで読む
  try{ return new TextDecoder('utf-8',{fatal:true}).decode(buf); }catch(_){ return new TextDecoder('shift_jis').decode(buf); } }
function parseCSV(text,keep){ // 引用符の中の改行とタブ区切りにも対応
  const head=text.split(/\r?\n/).slice(0,5).join('\n'), sep=(head.match(/\t/g)||[]).length>(head.match(/,/g)||[]).length? '\t' : ',', out=[]; let row=[],v='',q=false;
  const t=text.replace(/^\ufeff/,''); for(let i=0;i<t.length;i++){ const ch=t[i]; if(q){ if(ch==='"'){ if(t[i+1]==='"'){ v+='"'; i++; } else q=false; } else v+=ch; } else if(ch==='"'&&v==='') q=true; else if(ch===sep){ row.push(v); v=''; } else if(ch==='\n'){ row.push(v.replace(/\r$/,'')); out.push(row); row=[]; v=''; } else v+=ch; }
  if(v!==''||row.length){ row.push(v.replace(/\r$/,'')); out.push(row); } return keep? out : out.map(r=>r.map(x=>x.trim())).filter(r=>r.some(x=>x!=='')); }
function readDate(t){ const s=String(t||'').normalize('NFKC').trim(), p=x=>String(x).padStart(2,'0'); let m=/^(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})日?(?:\D.*)?$/.exec(s)||/^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if(!m){ const e=/^(?:R|令和)(\d{1,2})[-\/.年](\d{1,2})[-\/.月](\d{1,2})日?$/i.exec(s); if(e) m=[0,2018+ +e[1],e[2],e[3]]; else if((m=/^(\d{2})[-\/.](\d{1,2})[-\/.](\d{1,2})$/.exec(s))) m=[0,2000+ +m[1],m[2],m[3]]; }
  if(!m) return ''; const d=m[1]+'-'+p(m[2])+'-'+p(m[3]); return parseDateRaw(d)!=null? d : ''; }
function readMoney(t){ let s=String(t||'').normalize('NFKC').replace(/[,¥\\円\s]/g,''), neg=/^[-−▲△(]/.test(s); s=s.replace(/^[-−▲△+(]+|\)$/g,''); return /^\d+(\.\d+)?$/.test(s)? (neg?-1:1)*+s : null; }
function guessColumns(rows){ // 日付・内容・出金・入金の列を、見出しと中身から当てる
  const w=Math.max(...rows.map(r=>r.length)), share=(c,f)=>{ const v=rows.map(r=>r[c]).filter(x=>x); return v.length? v.filter(f).length/rows.length : 0; };
  const hi=Math.max(0,rows.findIndex(r=>r.some(x=>readDate(x)))-1), headRow=rows[hi].some(x=>readDate(x))? [] : rows[hi], name=(re,ok)=>{ for(let c=0;c<w;c++) if(re.test(headRow[c]||'')&&ok(c)) return c; return -1; };
  const isD=c=>share(c,x=>readDate(x))>0.4, isM=c=>share(c,x=>readMoney(x)!=null&&!readDate(x))>0.02, isT=c=>share(c,x=>readMoney(x)==null&&!readDate(x))>0.3, best=(f,skip)=>{ let b=-1,bv=0.3; for(let c=0;c<w;c++){ if(skip.includes(c)) continue; const v=share(c,f); if(v>bv+1e-9){ b=c; bv=v; } } return b; };
  let date=name(/利用日|取引日|日付|年月日|date/i,isD); if(date<0) date=best(x=>readDate(x),[]);
  let inc=name(/入金|預入|預り|受取/,isM), amt=name(/出金|支払金額|引出|お支払|利用金額|ご利用額|利用額|金額|amount/i,c=>isM(c)&&c!==inc&&c!==date); if(amt<0) amt=best(x=>readMoney(x)!=null&&!readDate(x),[date,inc]);
  let text=name(/内容|摘要|利用店|利用先|加盟店|店名|商品|名称|description/i,isT); if(text<0) text=best(x=>readMoney(x)==null&&!readDate(x),[date,amt,inc]);
  return {date,text,amt,inc,width:w,names:Array.from({length:w},(_,c)=>headRow[c]||colName(c)+'列')}; }
function kakeiParse(rows,g){ const rules=kakeiRules(), out=[], bad=[]; rows.forEach(r=>{ const d=readDate(r[g.date]); if(!d){ bad.push(r); return; } const t=r[g.text]||'', a=g.amt>=0? readMoney(r[g.amt]) : null, n=g.inc>=0? readMoney(r[g.inc]) : null;
    if(a){ out.push([d,t,kakeiCat(t,rules),a]); } else if(n){ const c=kakeiCat(t,rules); out.push([d,t,KAKEI_IN.includes(c)||c===KAKEI_SKIP?c:'その他の収入',n]); } else bad.push(r); }); return {out,bad}; }
function kakeiAdd(items,opt){ // 明細へ足す。同じ日付・内容・金額がもうある分は飛ばす（同じ月のCSVを2回入れても増えない）
  const q=kakeiLog(); if(!q||READONLY) return null; opt=opt||{}; const s=doc.sheets[q.i], cs=s.cells, key=x=>[x[0],foldText(x[1]),+x[3]].join('|'); pushUndo();
  if(opt.clearSample){ for(const a in cs) if(parseAddr(a).r>0) delete cs[a]; delete s.sample; }
  const have=new Map(); let end=1; for(const a in cs){ const p=parseAddr(a); if(p.r>0&&p.c<4&&cs[a].v!=null&&cs[a].v!=='') end=Math.max(end,p.r+1); }
  for(let r=2;r<=end;r++){ const g=c=>(cs[c+r]||{}).v||'', d=readDate(g('A')); if(d){ const k=[d,foldText(g('B')),readMoney(g('D'))].join('|'); have.set(k,(have.get(k)||0)+1); } }
  let added=0,dup=0,full=0; for(const x of items){ const k=key(x), n=have.get(k)||0; if(n){ have.set(k,n-1); dup++; continue; } if(end>=KAKEI_LAST){ full++; continue; } end++; kakeiRow(s,end,x); added++; }
  s.rows=Math.max(80,end+30); for(let r=end+1;r<=s.rows;r++) cs['C'+r]={...(cs['C'+r]||{}),opts:KAKEI_CATS}; delete s.sample;
  const m=sheetIdx('今月'), ds=items.map(x=>x[0]).sort(); if(added&&m>=0&&ds.length){ const [y,mo]=ds[ds.length-1].split('-'), c=doc.sheets[m].cells; if(c.B2) c.B2.v=String(+y); if(c.B3) c.B3.v=String(+mo); }
  if(opt.clearSample) doc.name='家計簿'; if(opt.clearSample&&m>=0&&(doc.sheets[m].cells.A1||{}).v==='家計簿（見本・架空）') doc.sheets[m].cells.A1.v='家計簿';
  astCache.clear(); recalc(); buildGrid(); setName(doc.name); markDirty(); return {added,dup,full}; }
function kakeiReclass(){ // 未分類の行だけ、いまのルールで付け直す
  const q=kakeiLog(); if(!q||READONLY) return 0; const rules=kakeiRules(), cs=doc.sheets[q.i].cells, hit=[]; for(const a in cs){ const p=parseAddr(a); if(p.c!==1||p.r<1||!cs[a].v) continue; const c=cs['C'+(p.r+1)]; if(c&&c.v&&c.v!=='未分類') continue; const k=kakeiCat(cs[a].v,rules); if(k!=='未分類') hit.push([p.r+1,k]); }
  if(hit.length){ pushUndo(); hit.forEach(([r,k])=>{ cs['C'+r]={...(cs['C'+r]||{opts:KAKEI_CATS}),v:k}; }); commit(); } return hit.length; }
function showKakeiModal(){
  const q=kakeiLog(); if(!q||READONLY||REVIEW) return; if(editing) endEdit(true); const sample=!!doc.sheets[q.i].sample;
  openModal(`<h3>明細を取り込む</h3><div class="note">カード会社や銀行のサイトで保存したCSVを選ぶと、「分類ルール」の言葉で費目を付けて「明細」に足します。読み込みはこのブラウザの中だけで行い、どこにも送りません。</div>
    <label for="kk-file">CSVファイル（複数でも可）</label><input type="file" id="kk-file" accept=".csv,.tsv,.txt" multiple><div id="kk-body"></div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button><button id="kk-re">未分類を付け直す</button><button class="m-save" id="m-go" disabled>取り込む</button></div>`,true);
  let files=[]; const body=$('kk-body');
  const items=()=>files.flatMap(f=>kakeiParse(f.rows,f.g).out);
  const draw=()=>{ body.innerHTML=files.map((f,i)=>{ const p=kakeiParse(f.rows,f.g), sel=(k,none)=>`<select data-f="${i}" data-k="${k}">${none?'<option value="-1">なし</option>':''}${f.g.names.map((n,c)=>`<option value="${c}"${f.g[k]===c?' selected':''}>${escHtml(n)}</option>`).join('')}</select>`;
      return `<div style="margin-top:12px"><b>${escHtml(f.name)}</b><div class="gs-row">${[['date','日付'],['text','内容'],['amt','支払い'],['inc','入金']].map(x=>`<div><label>${x[1]}</label>${sel(x[0],x[0]==='inc')}</div>`).join('')}</div>
      <div class="gs-out">${p.out.length}件を読めました${p.bad.length?'（見出しや合計など、明細ではない'+p.bad.length+'行は飛ばします）':''}。費目が付かないもの ${p.out.filter(x=>x[2]==='未分類').length}件<br>${p.out.slice(0,4).map(x=>`<span style="font-size:13px">${escHtml(x[0])}　${escHtml(x[1])}　${escHtml(x[2])}　${x[3].toLocaleString('ja-JP')}円</span>`).join('<br>')}</div></div>`; }).join('')
      +(files.length&&sample?'<label class="chk"><input type="checkbox" id="kk-clr" checked>見本の明細を消してから入れる</label>':'');
    $('m-go').disabled=!items().length; body.querySelectorAll('select').forEach(x=>x.onchange=()=>{ files[+x.dataset.f].g[x.dataset.k]=+x.value; draw(); }); };
  $('kk-file').onchange=async e=>{ files=[]; for(const f of e.target.files){ const rows=parseCSV(decodeText(await f.arrayBuffer())); if(rows.length) files.push({name:f.name,rows,g:guessColumns(rows)}); } draw(); };
  $('kk-re').onclick=()=>{ const n=kakeiReclass(); closeModal(); toast(n? n+'件の費目を付け直しました（⌘Zで戻せます）' : '付け直せる明細はありません。「分類ルール」に言葉を足してください'); };
  $('m-go').onclick=()=>{ const r=kakeiAdd(items(),{clearSample:!!($('kk-clr')&&$('kk-clr').checked)}); closeModal(); if(r) toast(`${r.added}件を足しました`+(r.dup?`・重なっていた${r.dup}件は飛ばしました`:'')+(r.full?`・${KAKEI_LAST}行を超えた${r.full}件は入りません`:'')); };
}

// ==== 見出しの固定（左の列・上の行） ====
function applyFreeze(){ const st=$('frz-css'), f=sheet().freeze; if(!st) return; if(!f||(!f.r&&!f.c)){ if(st.textContent) st.textContent=''; frozen={w:0,h:0}; return; }
  let x=48,y=30,css=''; const trs=$('grid-t').tBodies[0].rows; let w=0; for(let c=0;c<f.c;c++) w+=colWidth(c); const cols=w<innerWidth*0.55? f.c : 0;   // 狭い画面では、固定した列だけで埋まるのを防ぐ
  const bg=(q,z,p)=>`${q}{position:sticky;${p};z-index:${z}}${q}.spill{background:#fff}${q}.sel{background:#eef3f9}${q}.cur{background:#fff}`;
  for(let c=0;c<cols;c++){ css+=bg(`#grid-t tbody td:nth-child(${c+2})`,5,`left:${x}px`); css+=`#grid-t thead th:nth-child(${c+2}){left:${x}px;z-index:8}`; x+=colWidth(c); }
  for(let r=0;r<Math.min(f.r,trs.length);r++){ css+=bg(`#grid-t tbody tr:nth-child(${r+1}) td`,5,`top:${y}px`)+`#grid-t tbody tr:nth-child(${r+1}) th.rh{position:sticky!important;top:${y}px;z-index:7}`; for(let c=0;c<cols;c++) css+=`#grid-t tbody tr:nth-child(${r+1}) td:nth-child(${c+2}){z-index:6}`; y+=trs[r].offsetHeight; }
  if(cols) css+=`#grid-t tbody td:nth-child(${cols+1}){border-right:2px solid #b8c7d6}`; if(f.r) css+=`#grid-t tbody tr:nth-child(${f.r}) td{border-bottom:2px solid #b8c7d6}`;
  css+='#grid-t thead th{z-index:7}#grid-t thead th.corner{z-index:9}#grid-t tbody th.rh{z-index:6}#dd-btn{z-index:5!important}'; frozen={w:x-48,h:y-30}; if(st.textContent!==css) st.textContent=css; }
let frozen={w:0,h:0};
function toggleFreeze(){ if(READONLY) return; pushUndo(); const s=sheet(); if(s.freeze){ delete s.freeze; toast('固定を外しました'); } else { const c=cur.r===0&&cur.c===0? {r:0,c:1} : {r:cur.r,c:cur.c}; s.freeze=c; toast((c.r?'上の'+c.r+'行':'')+(c.r&&c.c?'と':'')+(c.c?'左の'+c.c+'列':'')+'を固定しました'); } applyFreeze(); markDirty(); }
function tmplPL(){ // 収支計算（架空のカフェの月次PL・デモ既定）
  // 筋（2027-01-02。店も数字もすべて架空）:
  //  収入=飲食（来客数×営業日数×客単価）＋豆の販売＋焼き菓子（客の2割が400円の品を買う）
  //  費用=初期費用（保証金・居抜きの内装・設備・備品を4月に一括240万）＋家賃22万＋
  //       アルバイト人件費（客数に合わせて増やす）＋水道光熱・通信＋材料費（売上の30%）＋
  //       突発の設備修理＋広告費
  //  → 初期費用は年度内に回収する
  const d=newSheet('収支',42,16); d.freeze={r:0,c:1};
  d.colW={0:290}; for(let c=1;c<=12;c++)d.colW[c]=112; d.colW[13]=128;
  const mons=['4月','5月','6月','7月','8月','9月','10月','11月','12月','1月','2月','3月'];
  tset(d,'A1','藤沢駅前カフェ 月次収支計画（架空）',{bold:1});
  tset(d,'A3','項目',{bold:1});
  mons.forEach((m,i)=>tset(d,addrOf(2,1+i),m,{bold:1}));
  tset(d,addrOf(2,13),'合計',{bold:1});
  const guests=[35,40,46,52,58,62,65,68,74,66,68,77];   // 1日の来客数
  const beans =[8,10,14,18,20,26,32,36,48,34,36,42];     // 豆の販売数（袋）
  const repair=[0,0,0,30000,0,0,50000,0,0,0,40000,0];
  tset(d,'A4','来客数（人/日）');
  tset(d,'A5','営業日数（日）');
  tset(d,'A6','飲食売上');
  tset(d,'A7','焼き菓子売上');
  tset(d,'A8','豆の販売数（袋）');
  tset(d,'A9','豆の売上');
  tset(d,'A10','売上合計',{bold:1});
  tset(d,'A12','初期費用（保証金・内装・設備・備品）');
  tset(d,'A13','家賃');
  tset(d,'A14','人件費（アルバイト）');
  tset(d,'A15','水道光熱・通信・その他');
  tset(d,'A16','材料費');
  tset(d,'A17','設備の修理・追加');
  tset(d,'A18','広告費');
  tset(d,'A19','費用合計',{bold:1});
  tset(d,'A21','営業利益',{bold:1});
  tset(d,'A22','利益率');
  tset(d,'A23','借入残高（期首）');
  tset(d,'A24','支払利息');
  tset(d,'A25','経常利益（営業利益−支払利息）');
  tset(d,'A26','累計経常利益（初期費用の回収）');
  for(let i=0;i<12;i++){ const L=colName(1+i);
    tset(d,L+'4',guests[i]);
    tset(d,L+'5',26);
    tset(d,L+'6',`=${L}4*${L}5*$B$30`,{fmt:'yen'});
    tset(d,L+'7',`=${L}4*${L}5*$B$31*$B$32`,{fmt:'yen'});
    tset(d,L+'8',beans[i]);
    tset(d,L+'9',`=${L}8*$B$33`,{fmt:'yen'});
    tset(d,L+'10',`=${L}6+${L}7+${L}9`,{fmt:'yen',bold:1});
    if(i===0) tset(d,L+'12',2400000,{fmt:'yen'});           // 初期費用は4月のみ
    tset(d,L+'13',220000,{fmt:'yen'});
    tset(d,L+'14',i<3?200000:(i<6?250000:300000),{fmt:'yen'});
    tset(d,L+'15',95000,{fmt:'yen'});
    tset(d,L+'16',`=${L}10*$B$34`,{fmt:'yen'});
    if(repair[i]>0) tset(d,L+'17',repair[i],{fmt:'yen'});   // 突発なので無い月は空欄
    tset(d,L+'18',i<3?60000:30000,{fmt:'yen'});
    tset(d,L+'19',`=SUM(${L}12:${L}18)`,{fmt:'yen',bold:1});
    tset(d,L+'21',`=${L}10-${L}19`,{fmt:'yen',bold:1});
    tset(d,L+'22',`=IF(${L}10=0,0,${L}21/${L}10)`,{fmt:'pct'});
    // 借入: 期首残高→利息は残りに対してかかる→翌月期首=期首+利息−返済¥50,000
    const P=colName(i);   // 前月の列
    tset(d,L+'23',i===0? 3000000 : `=${P}23+${P}24-$B$36`,{fmt:'yen'});
    tset(d,L+'24',`=ROUND(${L}23*$B$35/12,0)`,{fmt:'yen'});
    tset(d,L+'25',`=${L}21-${L}24`,{fmt:'yen',bold:1});
    tset(d,L+'26',i===0? '=B25' : `=${P}26+${L}25`,{fmt:'yen'});
  }
  for(const r of [5,6,7,8,9,10,12,13,14,15,16,17,18,19,21,24,25])
    tset(d,'N'+r,`=SUM(B${r}:M${r})`,{fmt:(r===5||r===8)?'num':'yen',bold:[10,19,21,25].includes(r)?1:undefined});
  tset(d,'N22','=IF(N10=0,0,N21/N10)',{fmt:'pct'});
  tset(d,'N23','=M23+M24-$B$36',{fmt:'yen'});   // 期末残高
  tset(d,'N26','=M26',{fmt:'yen'});
  tset(d,'A29','前提（ここを変えると、表の全部の月が変わる）',{bold:1});
  [['飲食の客単価',850,'yen'],['焼き菓子を買う客の割合','20%','pct'],['焼き菓子の単価',400,'yen'],['豆の単価（1袋）',1400,'yen'],['材料費の割合（売上に対して）','30%','pct'],['借入の利率（年）','2.5%','pct'],['毎月の返済額',50000,'yen']].forEach((x,i)=>{ tset(d,'A'+(30+i),x[0]); tset(d,'B'+(30+i),x[1],{fmt:x[2]}); });
  return {...wrapDoc('藤沢駅前カフェ 収支計画（架空）',[d]),plans:{targets:['N21','N22','N10','N26'].map(a=>'収支!'+a)}};
}

// ==== SlideKit書き出し（data属性表・PPTX変換可能） ====
function buildSlideHtml(){
  const u=exportRange();
  const nR=u.r2-u.r1+1, nC=u.c2-u.c1+1;
  // 列幅を1152pxに比例配分
  let tw=0; const ws=[];
  for(let c=u.c1;c<=u.c2;c++){ ws.push(colWidth(c)); tw+=colWidth(c); }
  const W=1152; const colPx=ws.map(w=>Math.round(w/tw*W));
  const fs=nR>16?15:16;                       // PPTX 0.75換算で11.25pt/12pt（下限順守）
  let rows='';
  for(let r=u.r1;r<=u.r2;r++){
    rows+='<tr>';
    const isHead=(r===u.r1);
    for(let c=u.c1;c<=u.c2;c++){
      const a=addrOf(r,c), v=V(a), cl=sheet().cells[a];
      const num=(typeof v==='number');
      const tag=isHead?'th':'td';
      let st;
      if(isHead) st=`background:#21537f;color:#fafafa;padding:7px 10px;text-align:${num?'right':'left'};font-weight:700;font-size:${fs}px`;
      // 決定: 罫線はSlideKitトークンの #d4dde7 を使う（#e2e8f0 等はslide-guardの許可色外でPPTX化が止まる）
      // 根拠=.kiro/steering/slide-contract-detail.md のカラートークン表
      else st=`padding:5px 10px;border-bottom:1px solid #d4dde7;color:#121212;text-align:${num?'right':'left'};`+
        `${cl&&cl.bold?'font-weight:700;':''}font-size:${fs}px`;
      rows+=`<${tag} style="${st}">${isCovered(sheet(),a)?'':escHtml(displayOf(a))}</${tag}>`;
    }
    rows+='</tr>';
  }
  return slidePage(`<table data-x="64" data-y="120" data-w="1152"
         style="position:absolute;left:64px;top:120px;width:1152px;border-collapse:collapse;font-size:${fs}px;table-layout:fixed">
    <colgroup>${colPx.map(w=>`<col style="width:${w}px">`).join('')}</colgroup>
    ${rows}
  </table>`,doc.name);
}
function slidePage(body,title){ // SlideKit形式の1枚（見出し＋中身）
  const editJs=new URL('../SlideKit/slide-edit.js',location.href).href;
  return `<!DOCTYPE html>
<html lang="ja">
<head><meta charset="utf-8"><title>${escHtml(title)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Yu Gothic','游ゴシック','Noto Sans JP',sans-serif;background:#2d3748;display:flex;flex-direction:column;align-items:center;padding:20px 0 60px;font-weight:400}
.slide{width:1280px;height:720px;position:relative;overflow:hidden;margin:12px 0;background:#fafafa}
.tb{position:absolute;overflow:hidden;line-height:1.5}
</style></head>
<body>
<!-- SLIDE: ${escHtml(title)} -->
<div class="slide" data-bg="#fafafa" style="background:#fafafa">
  <div class="tb" data-x="64" data-y="48" data-w="1152" data-h="44" data-font-size="28" data-bold="1" data-color="#183251"
       style="left:64px;top:48px;width:1152px;height:44px;font-size:28px;font-weight:700;color:#183251">${escHtml(title)}</div>
  ${body}
</div>
<!-- /SLIDE -->
<script src="${editJs}"><\/script>
</body>
</html>`;
}

// ==== グラフ用データ（範囲→ {labels, series} ） ====
function buildChartData(){
  // ヘッダ行/列は「文字が多数派か」で自動判定し、短い方の次元を系列にする（Excelの流儀）
  const u=exportRange();
  const val=(r,c)=>V(addrOf(r,c));
  const disp=(r,c)=>displayOf(addrOf(r,c));
  const isTextish=v=>v!=null&&v!==''&&typeof v!=='number';
  let tx=0,nm=0;
  for(let c=u.c1+1;c<=u.c2;c++){ const v=val(u.r1,c); if(isTextish(v))tx++; else if(typeof v==='number')nm++; }
  const hR=tx>nm;                                    // 先頭行がヘッダか
  tx=0; nm=0;
  for(let r=u.r1+1;r<=u.r2;r++){ const v=val(r,u.c1); if(isTextish(v))tx++; else if(typeof v==='number')nm++; }
  const hC=tx>nm;                                    // 先頭列がラベル列か
  const r0=u.r1+(hR?1:0), c0=u.c1+(hC?1:0);
  const nR=u.r2-r0+1, nC=u.c2-c0+1;                  // データ行数・列数
  const byRows=nC>nR;                                // 横長なら 行=系列・列=ラベル
  const labels=[], series=[];
  const isBold=(r,c)=>!!(sheet().cells[addrOf(r,c)]||{}).bold;
  const yenish=(r,c)=>{ const cl=sheet().cells[addrOf(r,c)]; return cl&&cl.fmt==='yen'; };
  if(byRows){
    for(let c=c0;c<=u.c2;c++) labels.push(hR? (disp(u.r1,c)||colName(c)) : colName(c));
    for(let r=r0;r<=u.r2;r++){
      let hasNum=false,yen=0,n=0;
      for(let c=c0;c<=u.c2;c++){ if(typeof val(r,c)==='number'){ hasNum=true; n++; if(yenish(r,c))yen++; } }
      if(!hasNum) continue;
      series.push({name:hC? (disp(r,u.c1)||String(r-r0+1)) : '行'+(r+1), yen:yen>n/2, bold:hC&&isBold(r,u.c1),
        values:labels.map((_,i)=>{ const v=val(r,c0+i); return typeof v==='number'? v:0; })});
    }
  }else{
    for(let r=r0;r<=u.r2;r++) labels.push(hC? (disp(r,u.c1)||String(r-r0+1)) : String(r+1));
    for(let c=c0;c<=u.c2;c++){
      let hasNum=false,yen=0,n=0;
      for(let r=r0;r<=u.r2;r++){ if(typeof val(r,c)==='number'){ hasNum=true; n++; if(yenish(r,c))yen++; } }
      if(!hasNum) continue;
      series.push({name:hR? (disp(u.r1,c)||colName(c)) : colName(c), yen:yen>n/2, bold:false,
        values:labels.map((_,i)=>{ const v=val(r0+i,c); return typeof v==='number'? v:0; })});
    }
  }
  // 「合計」のラベルは除外（月次と同じ軸に載るとスケールが潰れる・円では二重カウント）
  for(let i=labels.length-1;i>=0;i--){
    const t=String(labels[i]).trim();
    if(t==='合計'||t==='計'||/^total$/i.test(t)){
      labels.splice(i,1); for(const s of series) s.values.splice(i,1);
    }
  }
  // 桁あふれ対策: 最大値が100万以上なら万円スケール。その際、円書式でない系列
  // （人数・時間など単位の違うもの）は軸が無意味になるので外す
  let maxAbs=0;
  for(const s of series) for(const v of s.values) maxAbs=Math.max(maxAbs,Math.abs(v));
  let unit='', out=series;
  if(maxAbs>=1e6){ unit='万円';
    const yen=series.filter(s=>s.yen);
    out=yen.length? yen : series;
    for(const s of out) s.values=s.values.map(v=>Math.round(v/1000)/10);
  }
  return {labels,series:out,unit};
}
function buildPieData(){ // 円/ドーナツ用: 各系列の合計の構成比（負・ゼロは除外）
  const d=buildChartData();
  return {unit:d.unit,
    slices:d.series.map(s=>({name:s.name,value:s.values.reduce((a,b)=>a+b,0)}))
      .filter(s=>s.value>0)};
}
// ==== モーダル ====
function openModal(html,wide){
  const m=$('modal'); m.className='modal'+(wide?' wide':''); m.innerHTML=html;
  $('modal-bg').classList.add('show');
  const c=$('m-cancel'); if(c) c.onclick=closeModal;
}
function closeModal(){ $('modal-bg').classList.remove('show'); $('modal').innerHTML=''; }

// ==== 式の入力を助ける: クリックでセル番地・関数の候補・引数の説明 ====
let pointing=null, pointDrag=false;      // {box,from,end,anchor} 直前にクリックで入れた番地
function formulaBox(){ const b=editing? ed() : document.activeElement===$('fx')? $('fx') : null; return b&&b.value[0]==='='&&!READONLY? b : null; }
function inString(t){ return (t.split('"').length-1)%2===1; }
function endPoint(){ pointing=null; $('fill-box').style.display='none'; }
function pointAt(p,extend){ // 式を書いている途中なら、セルの番地を入れて true
  const b=formulaBox(); if(!b) return false;
  const live=pointing&&pointing.box===b&&b.selectionStart===pointing.end;
  if(extend&&!live) return false;
  const head=b.value.slice(0,live? pointing.from : b.selectionStart);
  if(!live&&(inString(head)||!/[=(,+\-*\/^&<>:]\s*$/.test(head))) return false;
  const a=extend? pointing.anchor : p, rg={r1:Math.min(a.r,p.r),c1:Math.min(a.c,p.c),r2:Math.max(a.r,p.r),c2:Math.max(a.c,p.c)};
  const ref=rangeToStr(rg), tail=b.value.slice(live? pointing.end : b.selectionEnd);
  b.value=head+ref+tail; b.setSelectionRange(head.length+ref.length,head.length+ref.length);
  pointing={box:b,from:head.length,end:head.length+ref.length,anchor:a};
  if(b!==$('fx')) $('fx').value=b.value;
  positionBox($('fill-box'),rg); showFnHelp(b);
  return true;
}
// 名前: [引数, 説明]
const FN_HELP={
  SUM:['数値, …','合計'],AVERAGE:['数値, …','平均'],MIN:['数値, …','最小'],MAX:['数値, …','最大'],COUNT:['値, …','数値の個数'],COUNTA:['値, …','空でないセルの個数'],COUNTBLANK:['範囲','空のセルの個数'],
  SUBTOTAL:['集計(9=合計 1=平均 3=個数), 範囲','絞り込みで見えている行だけを集計'],PRODUCT:['数値, …','掛け合わせる'],SUMPRODUCT:['範囲1, 範囲2, …','同じ位置どうしを掛けて合計'],
  IF:['条件, 合うとき, 合わないとき','条件で値を変える'],IFS:['条件1, 値1, …','上から順に条件を見る'],SWITCH:['値, 候補1, 結果1, …, その他','値で結果を選ぶ'],CHOOSE:['番号, 値1, 値2, …','番号で値を選ぶ'],
  IFERROR:['値, エラーのとき','エラーを別の値にする'],IFNA:['値, 無いとき','#N/A を別の値にする'],AND:['条件, …','すべて合うか'],OR:['条件, …','どれか合うか'],NOT:['条件','逆にする'],
  SUMIF:['条件範囲, 条件, [合計範囲]','条件に合う分の合計'],SUMIFS:['合計範囲, 条件範囲1, 条件1, …','すべての条件に合う分の合計'],COUNTIF:['範囲, 条件','条件に合う個数'],COUNTIFS:['条件範囲1, 条件1, …','すべての条件に合う個数'],
  AVERAGEIF:['条件範囲, 条件, [平均範囲]','条件に合う分の平均'],AVERAGEIFS:['平均範囲, 条件範囲1, 条件1, …','すべての条件に合う分の平均'],MAXIFS:['最大範囲, 条件範囲1, 条件1, …','条件に合う中の最大'],MINIFS:['最小範囲, 条件範囲1, 条件1, …','条件に合う中の最小'],
  XLOOKUP:['キー, 探す範囲, 返す範囲, [無いとき]','表から探して返す（完全一致）'],VLOOKUP:['キー, 範囲, 何列目, 0','左端の列から探す（0で完全一致）'],HLOOKUP:['キー, 範囲, 何行目, 0','上端の行から探す'],INDEX:['範囲, 行, [列]','位置を指定して取り出す'],MATCH:['キー, 範囲, 0','何番目にあるか'],
  ROUND:['数値, 桁','四捨五入'],ROUNDUP:['数値, 桁','切り上げ'],ROUNDDOWN:['数値, 桁','切り捨て'],TRUNC:['数値, [桁]','小数を切り捨て'],MROUND:['数値, 単位','単位の倍数に丸める'],CEILING:['数値, 単位','単位の倍数に切り上げ'],FLOOR:['数値, 単位','単位の倍数に切り捨て'],
  ABS:['数値','絶対値'],INT:['数値','整数に切り下げ'],MOD:['数値, 割る数','余り'],POWER:['数値, 指数','べき乗'],SQRT:['数値','平方根'],EXP:['数値','eのべき乗'],LN:['数値','自然対数'],LOG:['数値, [底]','対数'],SIGN:['数値','符号'],PI:['','円周率'],
  MEDIAN:['数値, …','中央値'],STDEV:['数値, …','標準偏差（標本）'],STDEVP:['数値, …','標準偏差（全体）'],VAR:['数値, …','分散（標本）'],VARP:['数値, …','分散（全体）'],LARGE:['範囲, 順位','大きい方から何番目'],SMALL:['範囲, 順位','小さい方から何番目'],RANK:['数値, 範囲, [1で昇順]','順位'],PERCENTILE:['範囲, 0〜1','百分位'],QUARTILE:['範囲, 0〜4','四分位'],
  PMT:['利率, 回数, 借入額','毎回の返済額（月払いは年利÷12）'],IPMT:['利率, 何回目, 回数, 借入額','返済のうち利息の分'],PPMT:['利率, 何回目, 回数, 借入額','返済のうち元金の分'],NPER:['利率, 返済額, 借入額','返し終わるまでの回数'],RATE:['回数, 返済額, 借入額','利率'],PV:['利率, 回数, 毎回の額','今の価値'],FV:['利率, 回数, 毎回の額, [元手]','将来の価値'],NPV:['割引率, 収支, …','正味現在価値'],IRR:['収支の範囲','内部収益率'],
  TODAY:['','今日'],DATE:['年, 月, 日','日付を作る'],YEAR:['日付','年'],MONTH:['日付','月'],DAY:['日付','日'],EDATE:['日付, 月数','何か月後'],EOMONTH:['日付, 月数','月末'],DAYS:['終わり, 始まり','日数'],WEEKDAY:['日付, [種類]','曜日の番号'],NETWORKDAYS:['始まり, 終わり','土日を除く日数'],
  TEXT:['値, "書式"','書式をつけて文字にする'],TEXTJOIN:['区切り, 1, 範囲, …','区切りを入れてつなぐ'],CONCAT:['文字, …','つなぐ'],LEFT:['文字, 文字数','左から'],RIGHT:['文字, 文字数','右から'],MID:['文字, 何文字目, 文字数','途中から'],LEN:['文字','文字数'],SUBSTITUTE:['文字, 前, 後','置き換える'],REPLACE:['文字, 何文字目, 文字数, 後','位置で置き換える'],FIND:['探す文字, 文字','何文字目か（大小を区別）'],SEARCH:['探す文字, 文字','何文字目か'],TRIM:['文字','余分な空白を取る'],UPPER:['文字','大文字'],LOWER:['文字','小文字'],REPT:['文字, 回数','くり返す'],VALUE:['文字','数値にする'],
  ISBLANK:['値','空か'],ISNUMBER:['値','数値か'],ISTEXT:['値','文字か'],ISERROR:['値','エラーか'],ISNA:['値','#N/A か'],ROW:['セル','行番号'],COLUMN:['セル','列番号'],ROWS:['範囲','行数'],COLUMNS:['範囲','列数'],
};
let fnBox=null, fnList=[], fnSel=-1;
function hideFnHelp(){ const h=$('fnh'); if(h) h.hidden=true; fnList=[]; fnSel=-1; }
function openCall(t){ // カーソルが中にいる関数と、何番目の引数か
  const st=[]; let q=false;
  for(let i=0;i<t.length;i++){ const ch=t[i]; if(ch==='"'){ q=!q; continue; } if(q) continue;
    if(ch==='('){ const m=/([A-Za-z][A-Za-z0-9.]*)$/.exec(t.slice(0,i)); st.push({f:m? m[1].toUpperCase() : '',n:0}); } else if(ch===')') st.pop(); else if(ch===','&&st.length) st[st.length-1].n++; }
  return st.reverse().find(x=>FN_HELP[x.f]);
}
function showFnHelp(b){
  const h=$('fnh'); hideFnHelp(); fnBox=b;
  const t=b.value.slice(0,b.selectionStart); if(t[0]!=='='||inString(t)) return;
  const w=/(?:^=|[^A-Za-z0-9_.$!\u00C0-\uFFFF])([A-Za-z]{1,12})$/.exec(t);
  if(w){ const k=w[1].toUpperCase(); fnList=Object.keys(FN_HELP).filter(n=>n.startsWith(k)).sort((x,y)=>x.length-y.length||(x<y?-1:1)).slice(0,8); }
  if(fnList.length) h.innerHTML=fnList.map((n,i)=>`<button type="button" data-i="${i}"><b>${n}</b><span>${escHtml(FN_HELP[n][1])}</span></button>`).join('');
  else{ const c=openCall(t); if(!c) return; const ps=FN_HELP[c.f][0].split(', ');
    h.innerHTML=`<div class="sig"><code>${c.f}(${ps.map((x,i)=>i===Math.min(c.n,ps.length-1)? '<b>'+escHtml(x)+'</b>' : escHtml(x)).join(', ')})</code><div>${escHtml(FN_HELP[c.f][1])}</div></div>`; }
  h.hidden=false; const r=b.getBoundingClientRect(), hh=h.offsetHeight;
  h.style.left=Math.max(6,Math.min(r.left,innerWidth-h.offsetWidth-6))+'px';
  h.style.top=(r.bottom+4+hh>innerHeight? r.top-hh-4 : r.bottom+4)+'px';
}
function takeFn(i){ const b=fnBox, n=fnList[i]; if(!b||!n) return;
  const t=b.value.slice(0,b.selectionStart).replace(/[A-Za-z]+$/,'')+n+'(', rest=b.value.slice(b.selectionStart).replace(/^\(/,'');
  b.value=t+rest; b.setSelectionRange(t.length,t.length); if(b!==$('fx')) $('fx').value=b.value; showFnHelp(b); }
function wireFormulaBox(b){
  b.addEventListener('input',()=>{ endPoint(); showFnHelp(b); });
  b.addEventListener('click',()=>showFnHelp(b));
  b.addEventListener('blur',()=>{ hideFnHelp(); endPoint(); });
  b.addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229||!fnList.length) return;
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){ fnSel=(fnSel+(e.key==='ArrowDown'?1:-1)+fnList.length)%fnList.length;
      $('fnh').querySelectorAll('button').forEach((x,i)=>x.classList.toggle('on',i===fnSel)); }
    else if(e.key==='Tab'||(e.key==='Enter'&&fnSel>=0)) takeFn(Math.max(0,fnSel));
    else return;
    e.preventDefault(); e.stopImmediatePropagation();
  },true);
  if(!wireFormulaBox.done){ wireFormulaBox.done=1; $('fnh').addEventListener('mousedown',e=>{ e.preventDefault(); const x=e.target.closest('button'); if(x) takeFn(+x.dataset.i); }); }
}

// ==== 逆算: 目標の値にするには、もとの数字をいくつにすればよいか ====
//   Excelのゴールシークは1セルしか動かせない。ここでは「毎月の客数」のような並びを、同じ倍率でまとめて動かせる。
function readRef(str){ // 'B4' 'B4:M4' 'シート!B4:M4' → {si,cells}
  const m=/^(?:'?([^'!]+)'?!)?(.+)$/.exec(String(str||'').trim()); if(!m) return null;
  const si=m[1]? sheetIdx(m[1]) : doc.active, p=m[2].toUpperCase().replace(/\$/g,'').split(':'); if(si<0||p.length>2||p.some(x=>!parseAddr(x))) return null;
  return {si,cells:rangeAddrs(p[0],p[1]||p[0])};
}
function isInput(si,a){ const c=doc.sheets[si].cells[a], raw=c&&c.v; if(c&&(c.opts||c.fmt==='raw')||(doc.sheets[si].name==='明細'&&kakeiLog())) return false; return raw!=null&&raw!==''&&raw[0]!=='='&&!DATE_RE.test(raw)&&typeof cellValue(a,si)==='number'; }
function collectInputs(si,a){ // 目標の式を遡って、手で入れた数字を集める
  const seen=new Set(), out=[];
  const walk=(k,ad)=>{ const key=k+'!'+ad; if(seen.has(key)) return; seen.add(key); const raw=(doc.sheets[k].cells[ad]||{}).v;
    if(raw==null||raw==='') return; if(raw[0]!=='='){ if(isInput(k,ad)) out.push({si:k,a:ad}); return; }
    let ast; try{ ast=parseFormula(raw.slice(1)); }catch(_){ return; } dig(ast,k); };
  const dig=(nd,k)=>{ if(!nd) return;
    if(nd.n==='ref'||nd.n==='range'){ const t=resolveSheet(nd,k); if(t>=0) (nd.n==='ref'? [nd.v.replace(/\$/g,'')] : rangeAddrs(nd.a,nd.b)).forEach(x=>walk(t,x)); return; }
    dig(nd.a,k); dig(nd.b,k); (nd.args||[]).forEach(x=>dig(x,k)); };
  walk(si,a); return out;
}
function labelNear(si,r,c){ // 左の文字 → 無ければ上の文字
  const t=(y,x)=>{ const v=vals[si+'!'+addrOf(y,x)]; return typeof v==='string'&&v.trim()? v.trim() : ''; };
  for(let x=c-1;x>=0;x--){ const s=t(r,x); if(s) return s; }
  for(let y=r-1;y>=0;y--){ const s=t(y,c); if(s) return s; } return '';
}
function headNear(si,r,c){ for(let y=r-1;y>=0;y--){ const v=vals[si+'!'+addrOf(y,c)]; if(typeof v==='string'&&v.trim()) return v.trim(); } return ''; }
function groupInputs(list){ // 横（無ければ縦）に続く数字は1つの項目にまとめる
  const has=new Set(list.map(x=>x.si+'!'+x.a)), used=new Set(), out=[];
  for(const x of list){ const p=parseAddr(x.a), k=(r,c)=>x.si+'!'+addrOf(r,c); if(used.has(k(p.r,p.c))) continue;
    const free=(r,c)=>r>=0&&c>=0&&has.has(k(r,c))&&!used.has(k(r,c));
    const run=(dr,dc,r,c)=>{ r=r??p.r; c=c??p.c; const o=[], wide=(y,x)=>dr&&run(0,1,y,x).length>3;   // 縦に束ねる時、横に長い行の数字は混ぜない
      while(free(r-dr,c-dc)&&!wide(r-dr,c-dc)){ r-=dr; c-=dc; } for(;free(r,c)&&!wide(r,c);r+=dr,c+=dc) o.push(addrOf(r,c)); return o; };
    const down0=run(1,0), q0=parseAddr(down0[0]||x.a), fm=a=>(doc.sheets[x.si].cells[a]||{}).fmt||'', top=q0.r>0? vals[x.si+'!'+addrOf(q0.r-1,q0.c)] : '';
    const sameKind=typeof top==='string'&&top.trim()!==''&&!/^(値|数値|前提|設定)$/.test(top.trim())&&down0.every(a=>fm(a)===fm(down0[0]));   // 「前提」のように1行ずつ意味が違う並びは束ねない
    let cells=run(0,1), down=sameKind? down0 : [], vert=cells.length<2&&down.length>1; if(vert) cells=down;
    if(!vert&&cells.length<13&&down.length>cells.length&&cells.length<4){ cells=down; vert=down.length>1; }   // 「単価・数量」と並ぶ縦の表
    cells.forEach(a=>used.add(x.si+'!'+a)); const q=parseAddr(cells[0]);
    const label=(vert? headNear(x.si,q.r,q.c) : labelNear(x.si,q.r,q.c))||cells[0], row=vert? -1 : q.r;
    const mate=row<0? null : out.find(o=>o.si===x.si&&o.row===row&&o.label===label);   // 空欄で途切れた同じ行は1つにする
    if(mate){ const all=mate.cells.concat(cells).sort((a,b)=>parseAddr(a).c-parseAddr(b).c); if(rangeAddrs(all[0],all[all.length-1]).every(a=>!/^=/.test(rawIn(x.si,a)))){ mate.cells=all; continue; } }
    out.push({si:x.si,cells,label:vert&&cells.length>1? label+'をまとめて' : label,row});
    if(vert&&cells.length>1&&cells.length<=20) cells.forEach(a=>{ const p2=parseAddr(a), t=labelNear(x.si,p2.r,p2.c); if(t&&t!==label) out.push({si:x.si,cells:[a],label:t,row:-1}); }); }   // 1つずつでも選べる
  return out;
}
function withValues(lever,xs,fn){ // 一時的に数字を差し替えて計算し、必ず元へ戻す
  const cs=doc.sheets[lever.si].cells, old=lever.cells.map(a=>cs[a]);
  try{ lever.cells.forEach((a,i)=>{ cs[a]={...(cs[a]||{}),v:String(xs[i])}; }); vals={}; busy=new Set(); return fn(); }
  finally{ lever.cells.forEach((a,i)=>{ if(old[i]) cs[a]=old[i]; else delete cs[a]; }); }
}
function leverBase(lever){ return lever.cells.map(a=>{ const v=cellValue(a,lever.si); return typeof v==='number'? v : 0; }); }
function refOf(lever){ const a=lever.cells, s=a.length>1? a[0]+':'+a[a.length-1] : a[0]; return lever.si===doc.active? s : doc.sheets[lever.si].name+'!'+s; }
function goalInputs(target){ // 目標を左右する数字を、効きめの大きい順に
  const a=String(target).toUpperCase(), si=doc.active; recalc(); const now=V(a); if(typeof now!=='number') return [];
  const out=groupInputs(collectInputs(si,a)).map(g=>{ const base=leverBase(g), up=withValues(g,base.map(x=>x*1.1),()=>cellValue(a,si));
    recalc(); return {...g,base,effect:typeof up==='number'? up-now : 0}; });
  recalc(); return out.filter(g=>Math.abs(g.effect)>1e-9*Math.max(1,Math.abs(now))).sort((x,y)=>Math.abs(y.effect)-Math.abs(x.effect));
}
function publicLever(g){ return {label:g.label,range:refOf(g),values:g.base,effectOf10pct:g.effect}; }
function rawLike(raw,x){ // ¥・% の書き方は元のまま
  const n=+x.toPrecision(12); if(/%\s*$/.test(raw||'')) return +(x*100).toPrecision(12)+'%'; return /¥/.test(raw||'')? (n<0?'-':'')+'¥'+Math.abs(n) : String(n); }
function goalSeek(target,goal,change,opt){
  opt=opt||{}; const a=String(target).toUpperCase().replace(/\$/g,''), si=doc.active, lever=typeof change==='string'? readRef(change) : change;
  const fail=reason=>{ recalc(); return {ok:false,reason}; };
  goal=+goal; if(!parseAddr(a)||!isFinite(goal)) return fail('目標のセルか値を読めません'); if(!lever) return fail('動かすセルを読めません');
  recalc(); const now=V(a); if(typeof now!=='number') return fail('目標のセルが数値ではありません'); if(!/^=/.test(rawOf(a))) return fail('目標のセルには式が必要です');
  if(lever.cells.some(c=>!isInput(lever.si,c)&&rawIn(lever.si,c)!=='')) return fail('動かすセルに、数字ではないものか式があります');
  lever.cells=lever.cells.filter(c=>rawIn(lever.si,c)!==''||lever.cells.length===1); if(!lever.cells.length) return fail('動かすセルが空です');
  const base=leverBase(lever), many=base.length>1; if(many&&base.every(x=>x===0)) return fail('動かす数字が全部0なので、倍率では動かせません');
  const at=x=>many? base.map(b=>b*x) : [x], f=xs=>{ const v=withValues(lever,xs,()=>cellValue(a,si)); return typeof v==='number'&&isFinite(v)? v : NaN; }, g=x=>f(at(x))-goal;
  const x0=many? 1 : base[0]; let hit=Math.abs(g(x0))===0? {x:x0} : null, near={x:x0,y:g(x0)}, moved=false;
  const look=(dir,floor)=>{ let px=x0,py=g(x0), step=Math.max(Math.abs(x0)*0.01,many?0.01:0.01);
    for(let i=0;i<90;i++){ let x=px+dir*step; step*=1.25; let last=false; if(floor!=null&&x<=floor){ x=floor; last=true; } if(Math.abs(x)>1e13) break;
      const y=g(x); if(y===y){ if(Math.abs(y-py)>1e-12*Math.max(1,Math.abs(goal))) moved=true; if(Math.abs(y)<Math.abs(near.y)||near.y!==near.y) near={x,y};
        if(y===0) return {x}; if(py===py&&py*y<0) return {a:px,ya:py,b:x}; } px=x; py=y; if(last) break; } return null; };
  if(!hit){ const floor=x0>=0? 0 : null, c=[look(1,null),look(-1,floor)].filter(Boolean);
    if(!c.length&&!many&&floor===0) { const s=look(-1,null); if(s) c.push(s); }
    c.sort((p,q)=>Math.abs((p.x??p.a)-x0)-Math.abs((q.x??q.a)-x0)); hit=c[0]||null; }
  if(!hit) return fail(moved? 'この項目だけを動かしても、目標には届きません' : 'この項目を動かしても、目標の値は変わりません');
  let x=hit.x;
  if(x==null){ let p=hit.a,q=hit.b,yp=hit.ya; for(let i=0;i<200&&Math.abs(q-p)>1e-14*Math.max(1,Math.abs(p));i++){ const m=(p+q)/2,y=g(m); if(y===0){ p=q=m; break; } if(yp*y<0) q=m; else { p=m; yp=y; } }
    x=Math.abs(g(p))<=Math.abs(g(q))? p : q; }
  let xs=at(x);
  if(opt.integer){ const ok=v=>goal>=now? v>=goal-1e-9 : v<=goal+1e-9;   // 整数にした時は、目標に届く側を優先する
    xs=[Math.round,Math.ceil,Math.floor].map(r=>{ const v=xs.map(z=>r(num15(z))), y=f(v); return {v,y,ok:ok(y),d:Math.abs(y-goal)}; }).filter(o=>o.y===o.y).sort((p,q)=>(q.ok-p.ok)||p.d-q.d)[0].v; }
  else xs=xs.map(z=>+z.toPrecision(12));
  const result=f(xs); recalc();
  const exact=Math.abs(result-goal)<=1e-7*Math.max(1,Math.abs(goal)), out={ok:true,exact,target:a,goal,before:now,result,range:refOf(lever),from:base,to:xs,ratio:many? x : base[0]? xs[0]/base[0] : null,applied:false};
  if(!exact&&!opt.integer&&Math.abs(result-goal)>1e-3*Math.max(1,Math.abs(goal-now))) out.note='式に段差があるため、ちょうどの値は作れません。いちばん近い値です';
  if(opt.apply&&!READONLY){ pushUndo(); const cs=doc.sheets[lever.si].cells; lever.cells.forEach((c,i)=>{ cs[c]={...(cs[c]||{}),v:rawLike((cs[c]||{}).v,xs[i])}; }); commit(); out.applied=true; }
  return out;
}
function rawIn(si,a){ const c=doc.sheets[si].cells[a]; return c&&c.v!=null? c.v : ''; }
function showGoalModal(preset){
  if(READONLY||REVIEW) return; if(editing) endEdit(true);
  const a=preset||addrOf(cur.r,cur.c), c=cell(a), now=V(a), fm=n=>fmtNum(n,c&&c.fmt);
  if(!c||!/^=/.test(c.v||'')||typeof now!=='number'){ // 式のセルを選んでいない時は、候補を出す
    const list=Object.keys(sheet().cells).filter(k=>/^=/.test(rawOf(k))&&typeof V(k)==='number').map(k=>({k,p:parseAddr(k)}))
      .filter(o=>cell(o.k).bold&&labelNear(doc.active,o.p.r,o.p.c)).sort((x,y)=>y.p.c-x.p.c||x.p.r-y.p.r); const seen=new Set(), pick=list.filter(o=>!seen.has(o.p.r)&&seen.add(o.p.r)).slice(0,8);
    openModal(`<h3>逆算</h3><div class="note">「利益を100万円にするには、客数は何人いるか」のように、目標から逆にたどります。まず、目標にする式のセルを選んでから押してください。</div>
      ${pick.length? '<label>この表の候補</label><div class="gs-list">'+pick.map(o=>`<label data-pick="${o.k}"><span class="nm">${escHtml(labelNear(doc.active,o.p.r,o.p.c))}${headNear(doc.active,o.p.r,o.p.c)?'（'+escHtml(headNear(doc.active,o.p.r,o.p.c))+'）':''}</span><span class="ef">${o.k}　${escHtml(displayOf(o.k))}</span></label>`).join('')+'</div>':''}
      <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button></div>`);
    $('modal').querySelectorAll('[data-pick]').forEach(el=>el.onclick=()=>showGoalModal(el.dataset.pick)); return; }
  const p=parseAddr(a), name=labelNear(doc.active,p.r,p.c), head=headNear(doc.active,p.r,p.c), levers=goalInputs(a), sg=n=>(n>0?'+':'')+fm(n);
  openModal(`<h3>逆算</h3>
    <div class="gs-row"><div><label>目標</label><div style="padding:7px 0">${escHtml(name||a)}${head&&head!==name?'（'+escHtml(head)+'）':''}　${a}<br>いま <b>${escHtml(displayOf(a))}</b></div></div>
      <div><label for="gs-goal">めざす値</label><input id="gs-goal" inputmode="decimal" value="${c.fmt==='pct'? +(now*100).toFixed(1)+'%' : Math.round(now*100)/100}"></div></div>
    <label>動かす数字（右は、10%増やした時の変化。効きめの大きい順）</label>
    ${levers.length? '<div class="gs-list">'+levers.map((g,i)=>`<label><input type="radio" name="gs-l" value="${i}"${i?'':' checked'}><span class="nm">${escHtml(g.label)}<br><span class="ef">${escHtml(refOf(g))}</span></span><span class="ef">${escHtml(sg(g.effect))}</span></label>`).join('')+'</div>'
      :'<div class="note">この式のもとになる数字（手で入れたセル）が見つかりません。式の中に直接書いた数字は動かせないので、別のセルに出してください。</div>'}
    <label class="chk"><input type="checkbox" id="gs-int">整数にする（人数・個数など）</label>
    <div id="gs-res"></div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button><button id="gs-apply" hidden>表に入れる</button><button class="m-save" id="m-go"${levers.length?'':' disabled'}>計算する</button></div>`);
  const sel=()=>levers[+($('modal').querySelector('[name=gs-l]:checked')||{}).value], res=$('gs-res'), ap=$('gs-apply');
  const reset=()=>{ res.innerHTML=''; ap.hidden=true; }, sync=()=>{ const g=sel(); if(g) $('gs-int').checked=g.base.every(Number.isInteger)&&g.base.every(x=>Math.abs(x)<1e4); reset(); };
  const goalOf=()=>{ const t=$('gs-goal').value.normalize('NFKC').replace(/[,¥円\s]/g,''), m=/^(-?[\d.]+)(万|億|%)?$/.exec(t); return m&&m[1]!==''? +m[1]*({万:1e4,億:1e8,'%':0.01}[m[2]]||1) : NaN; };
  const run=apply=>{ const g=sel(), goal=goalOf(); if(!g) return; if(!isFinite(goal)){ res.innerHTML='<div class="gs-out">めざす値を数字で入れてください（100万 や 15% も使えます）</div>'; return; }
    const o=goalSeek(a,goal,{si:g.si,cells:g.cells.slice()},{integer:$('gs-int').checked,apply});
    if(!o.ok){ res.innerHTML=`<div class="gs-out">${escHtml(o.reason)}</div>`; ap.hidden=true; return; }
    if(apply){ closeModal(); toast('表に入れました（⌘Zで戻せます）'); return; }
    const gc=doc.sheets[g.si].cells[g.cells[0]], n=x=>fmtNum(+x.toPrecision(6),gc&&gc.fmt||(/%\s*$/.test(gc&&gc.v||'')?'pct':'num')), rg=v=>{ const lo=Math.min(...v),hi=Math.max(...v); return lo===hi? n(lo) : n(lo)+'〜'+n(hi); };
    res.innerHTML=`<div class="gs-out">${escHtml(g.label)}を <b>${escHtml(rg(o.to))}</b> に（いま ${escHtml(rg(o.from))}${o.ratio!=null?'・'+(+o.ratio.toFixed(2))+'倍':''}）<br>${escHtml(name||a)}は ${escHtml(fm(o.result))} になります${o.note?'<br>'+escHtml(o.note):''}</div>`; ap.hidden=false; };
  $('modal').querySelectorAll('[name=gs-l]').forEach(x=>x.onchange=sync); $('gs-goal').oninput=reset; $('gs-int').onchange=reset; sync();
  $('m-go').onclick=()=>run(false); ap.onclick=()=>run(true);
  $('gs-goal').addEventListener('keydown',e=>{ if(e.key==='Enter'&&!(e.isComposing||e.keyCode===229)){ e.preventDefault(); run(false); } }); $('gs-goal').focus(); $('gs-goal').select();
}

// ==== 試す: つまみで数字を動かし、結果を「案」として残して比べる ====
//   doc.plans={targets:['シート!I13',…], list:[{name:'元の案',set:{'シート!B4':'980'}},{name:'案1',set:{変えた分だけ}}], cur}
//   list[0].set は、どれかの案で触ったセル全部の「元の値」。表のセルには、いつも cur の案の値が入っている
const PLAN_MAX=8; let tryLevers=[], tryAll=false, trySliding=false;
function pkey(si,a){ return doc.sheets[si].name+'!'+a; }
function punkey(k){ const i=String(k).lastIndexOf('!'), si=sheetIdx(String(k).slice(0,i)), a=String(k).slice(i+1); return si>=0&&parseAddr(a)? {si,a} : null; }
function putRaw(k,raw){ const q=punkey(k); if(!q) return; const cs=doc.sheets[q.si].cells, c={...(cs[q.a]||{})}; if(raw==='') delete c.v; else c.v=String(raw); cs[q.a]=c; }
function getRaw(k){ const q=punkey(k); return q? rawIn(q.si,q.a) : ''; }
function guessTargets(){ const f=sheet().cells, seen=new Set();
  return Object.keys(f).filter(k=>/^=/.test(f[k].v||'')&&f[k].bold&&typeof V(k)==='number').map(k=>({k,p:parseAddr(k)})).filter(o=>labelNear(doc.active,o.p.r,o.p.c)).sort((x,y)=>y.p.c-x.p.c||x.p.r-y.p.r).filter(o=>!seen.has(o.p.r)&&seen.add(o.p.r)).slice(0,4).map(o=>pkey(doc.active,o.k)); }
function plansOf(){ if(!doc.plans||!Array.isArray(doc.plans.list)||!doc.plans.list.length) doc.plans={targets:(doc.plans&&doc.plans.targets)||guessTargets(),list:[{name:'元の案',set:{}}],cur:0}; return doc.plans; }
function syncPlan(){ const p=doc.plans; if(!p||!p.list) return; const base=p.list[0].set; for(const k in base){ const now=getRaw(k); if(p.cur===0) base[k]=now; else if(now===base[k]) delete p.list[p.cur].set[k]; else p.list[p.cur].set[k]=now; } }
function usePlan(i){ const p=plansOf(); syncPlan(); p.cur=i; const s=p.list[i].set, b=p.list[0].set; for(const k in b) putRaw(k,k in s? s[k] : b[k]); }
function planName(){ const n=new Set(plansOf().list.map(x=>x.name)); let i=1; while(n.has('案'+i)) i++; return '案'+i; }
function addPlan(name,copy){ const p=plansOf(); if(p.list.length>=PLAN_MAX) return false; syncPlan(); p.list.push({name:name||planName(),set:copy? {...(p.cur? p.list[p.cur].set : {})} : {}}); usePlan(p.list.length-1); return true; }
function dropPlan(i){ const p=plansOf(); if(i<1||i>=p.list.length) return; if(p.cur===i) usePlan(0); else syncPlan(); p.list.splice(i,1); if(p.cur>i) p.cur--; }
function remapPlans(name,axis,pos,delta){ const mv=k=>{ const i=k.lastIndexOf('!'); if(k.slice(0,i)!==name) return k; const q=parseAddr(k.slice(i+1)); if(!q) return null; const t=axis==='r'?q.r:q.c; if(delta<0&&t===pos) return null; if(t>=pos){ if(axis==='r') q.r+=delta; else q.c+=delta; } return name+'!'+addrOf(q.r,q.c); };
  remapKeys(mv); const p=doc.plans; if(!p||!p.list) return; p.targets=p.targets.map(mv).filter(Boolean); p.list.forEach(x=>{ const o={}; for(const k in x.set){ const n=mv(k); if(n) o[n]=x.set[k]; } x.set=o; }); }
function renamePlans(old,name){ const mv=k=>k.startsWith(old+'!')? name+k.slice(old.length) : k; remapKeys(mv); const p=doc.plans; if(!p||!p.list) return; p.targets=p.targets.map(mv); p.list.forEach(x=>{ const o={}; for(const k in x.set) o[mv(k)]=x.set[k]; x.set=o; }); }
function targetInfo(k){ const q=punkey(k); if(!q) return null; const p=parseAddr(q.a), h=headNear(q.si,p.r,p.c), t=labelNear(q.si,p.r,p.c); return {...q,k,fmt:(doc.sheets[q.si].cells[q.a]||{}).fmt,label:(t||q.a)+(h&&h!==t&&p.c>1&&typeof vals[q.si+'!'+addrOf(p.r-1,p.c)]!=='string'&&h.length<12&&!/わかること/.test(h)?'（'+h+'）':'')}; }
function evalSets(sets,targets){ // それぞれの数字を一時的に入れて計算し、必ず元へ戻す
  const ts=targets.map(targetInfo), keys=[...new Set(sets.flatMap(s=>Object.keys(s)))], old=keys.map(k=>{ const q=punkey(k); return q&&[q,doc.sheets[q.si].cells[q.a]]; });
  const back=()=>old.forEach(o=>{ if(!o) return; const cs=doc.sheets[o[0].si].cells; if(o[1]) cs[o[0].a]=o[1]; else delete cs[o[0].a]; });
  try{ return sets.map(s=>{ back(); for(const k in s) putRaw(k,s[k]); vals={}; busy=new Set(); return ts.map(t=>{ if(!t) return {v:{e:'#REF!'},d:'#REF!'}; const v=cellValue(t.a,t.si); return {v,d:displayOfIn(t.si,t.a)}; }); }); }
  finally{ back(); recalc(); }
}
function comparePlans(){ const p=plansOf(); syncPlan(); const b=p.list[0].set; return evalSets(p.list.map(x=>({...b,...x.set})),p.targets); }
function diffText(t,a,b){ if(typeof a!=='number'||typeof b!=='number') return ''; const d=a-b; if(Math.abs(d)<1e-9*Math.max(1,Math.abs(b))) return ''; return (d>0?'+':'')+fmtNum(d,t.fmt==='raw'?'num':t.fmt); }
function niceStep(x){ const e=Math.pow(10,Math.floor(Math.log10(x))), m=x/e; return (m>=5?5:m>=2?2:1)*e; }
function buildLevers(){ // 見ている数字を左右する項目を、効きめの大きい順に
  const p=plansOf(), seen=new Set(), list=[]; recalc(); for(const k of p.targets){ const q=punkey(k); if(q) for(const x of collectInputs(q.si,q.a)){ const id=x.si+'!'+x.a; if(!seen.has(id)){ seen.add(id); list.push(x); } } }
  const now=evalSets([{}],p.targets)[0], b=p.list[0].set;
  tryLevers=groupInputs(list).slice(0,60).map(g=>{ const keys=g.cells.map(a=>pkey(g.si,a)), base=keys.map((k,i)=>{ const raw=k in b? b[k] : rawIn(g.si,g.cells[i]); return readNum(raw); }), cs=doc.sheets[g.si].cells[g.cells[0]]||{}; return {...g,keys,base,fmt:cs.fmt||(/%\s*$/.test(cs.v||'')?'pct':/¥/.test(cs.v||'')?'yen':'num')}; }).filter(g=>g.base.some(x=>x));
  const sets=tryLevers.map(g=>{ const s={}; g.keys.forEach((k,i)=>s[k]=String(g.base[i]*1.1)); return s; }), up=evalSets(sets,p.targets);
  tryLevers.forEach((g,i)=>{ g.power=Math.max(0,...up[i].map((r,j)=>typeof r.v==='number'&&typeof now[j].v==='number'? Math.abs(r.v-now[j].v)/Math.max(1e-9,Math.abs(now[j].v)) : r.d!==now[j].d? 0.01 : 0)); });
  tryLevers=tryLevers.filter(g=>g.power>1e-9).sort((x,y)=>y.power-x.power);
  for(const g of tryLevers){ const x=g.base[0]; g.int=g.base.every(v=>Number.isInteger(v)&&Math.abs(v)<1e4); g.many=g.base.length>1;
    if(g.many){ g.min=0; g.max=2; g.step=0.01; } else { const st=niceStep(Math.abs(x)/50); g.step=g.int? Math.max(1,Math.round(st)) : st; const top=Math.ceil(Math.abs(x)*2/g.step)*g.step; g.min=x<0?-top:0; g.max=x<0?0:top; if(g.fmt==='pct'&&x>0&&x<=1) g.max=Math.min(1,g.max); } }
}
function readNum(raw){ const t=String(raw??'').replace(/[¥,\s]/g,''); return /%$/.test(t)? parseFloat(t)/100||0 : parseFloat(t)||0; }
function leverNow(g){ const v=g.keys.map(k=>readNum(getRaw(k))); if(!g.many) return v[0]; const i=g.base.findIndex(x=>x), m=v[i]/g.base[i]; return v.every((x,j)=>Math.abs(x-(g.int? Math.round(g.base[j]*m) : g.base[j]*m))<=(g.int?1:1e-6*Math.abs(g.base[j])+1e-9))? m : NaN; }
function leverText(g,x){ const f=v=>fmtNum(+v.toPrecision(6),g.fmt); if(!g.many) return f(x); const v=g.keys.map(k=>readNum(getRaw(k))), lo=Math.min(...v), hi=Math.max(...v); return (lo===hi? f(lo) : f(lo)+'〜'+f(hi))+(x===x&&Math.abs(x-1)>1e-9?'（'+(+x.toFixed(2))+'倍）':''); }
function setLever(g,x){ // つまみの値を表へ。元の案を動かしたら、自動で新しい案になる
  const p=plansOf(); if(!trySliding){ pushUndo(); trySliding=true; }
  if(p.cur===0){ if(!addPlan()){ toast('案は'+PLAN_MAX+'個までです。使わない案を消してください'); return false; } drawPlanTabs(); }
  const b=p.list[0].set; g.keys.forEach((k,i)=>{ if(!(k in b)) b[k]=getRaw(k); let v=g.many? g.base[i]*x : x; v=Math.abs(v-g.base[i])<1e-12? g.base[i] : g.int? Math.round(num15(v)) : +v.toPrecision(12); putRaw(k,v===g.base[i]? b[k] : rawLike(b[k],v)); });
  syncPlan(); return true; }
function tryOpen(){ const e=$('tryp'); return !!e&&!e.hidden; }
function toggleTry(on){ if(READONLY||REVIEW) return; if(editing) endEdit(true); const e=$('tryp'); on=on==null? e.hidden : on; if(on&&chkOpen()) toggleCheck(false); e.hidden=!on; document.body.classList.toggle('ck-try',on); $('ftry').classList.toggle('on',on); if(on) drawTry(); applyFreeze(); }
function drawPlanTabs(){ const p=plansOf(), el=$('tp-tabs'); if(!el) return; el.innerHTML=p.list.map((x,i)=>`<button data-p="${i}"${i===p.cur?' class="on"':''} title="${i?'もう一度押すと名前を変えられます':'元の数字'}">${escHtml(x.name)}</button>`).join('')+(p.list.length<PLAN_MAX?'<button data-p="new" title="いまの数字を写して、新しい案を作る">＋</button>':'');
  $('tp-del').hidden=p.cur===0; }
function drawTry(){ if(!tryOpen()) return; const p=plansOf(); syncPlan(); buildLevers(); drawPlanTabs(); const more=tryLevers.length>6, L=tryAll? tryLevers : tryLevers.slice(0,6);
  $('tp-lev').innerHTML=L.map((g,i)=>`<div class="tp-l"><div><span>${escHtml(g.label)}</span><output></output></div><input type="range" data-l="${i}" min="${g.min}" max="${g.max}" step="any" aria-label="${escHtml(g.label)}"></div>`).join('')+(more?`<button class="fbtn" id="tp-more">${tryAll?'少なくする':'ほかの数字も出す（あと'+(tryLevers.length-6)+'）'}</button>`:'')
    +(tryLevers.length?'':'<div class="note">見る数字を左右する「手で入れた数字」が見つかりません。</div>'); updateTry(); }
function updateTry(){ if(!tryOpen()) return; const p=plansOf(), ts=p.targets.map(targetInfo), b=p.list[0].set, was=p.cur? evalSets([b],p.targets)[0] : null;
  $('tp-res').innerHTML=ts.map((t,i)=>{ if(!t) return ''; const v=vals[t.si+'!'+t.a], d=was? diffText(t,v,was[i].v)||(displayOfIn(t.si,t.a)!==was[i].d&&typeof v!=='number'?'元は '+was[i].d:'') : ''; return `<div class="tp-r"><span>${escHtml(t.label)}</span><b>${escHtml(displayOfIn(t.si,t.a)||'-')}</b><small>${escHtml(d)}</small><button data-x="${i}" title="外す" aria-label="${escHtml(t.label)}を外す">×</button></div>`; }).join('');
  $('tp-lev').querySelectorAll('[data-l]').forEach(r=>{ const g=tryLevers[+r.dataset.l]; if(!g) return; const x=leverNow(g); if(document.activeElement!==r||!trySliding) r.value=x===x? x : 1; r.previousElementSibling.lastElementChild.textContent=leverText(g,x); r.closest('.tp-l').classList.toggle('chg',g.keys.some((k,i)=>k in b&&getRaw(k)!==b[k])); }); }
let tryRaf=0;
function wireTry(){ const e=$('tryp'); if(!e) return; $('ftry').onclick=()=>toggleTry(); $('tp-close').onclick=()=>toggleTry(false);
  $('tp-lev').addEventListener('input',ev=>{ const r=ev.target.closest('[data-l]'); if(!r) return; const g=tryLevers[+r.dataset.l], mid=g.many?1:g.base[0]; let x=+r.value; x=Math.abs(x-mid)<(g.max-g.min)*0.012? mid : num15(Math.round(x/g.step)*g.step); if(!setLever(g,x)) return; cancelAnimationFrame(tryRaf); tryRaf=requestAnimationFrame(()=>{ recalc(); refreshCells(); markDirty(); updateTry(); }); });
  $('tp-lev').addEventListener('change',ev=>{ if(!ev.target.closest('[data-l]')) return; trySliding=false; ev.target.blur(); cancelAnimationFrame(tryRaf); recalc(); refreshCells(); markDirty(); updateTry(); });
  $('tp-lev').addEventListener('click',ev=>{ if(ev.target.id==='tp-more'){ tryAll=!tryAll; drawTry(); } });
  $('tp-res').addEventListener('click',ev=>{ const x=ev.target.closest('[data-x]'); if(x){ pushUndo(); plansOf().targets.splice(+x.dataset.x,1); markDirty(); drawTry(); } });
  $('tp-add').onclick=()=>{ const a=addrOf(cur.r,cur.c), k=pkey(doc.active,a), p=plansOf(); if(!/^=/.test(rawOf(a))){ toast('表の中の、式が入ったセルを選んでから押してください'); return; } if(p.targets.includes(k)){ toast('もう入っています'); return; } pushUndo(); p.targets.push(k); markDirty(); drawTry(); };
  $('tp-tabs').addEventListener('click',ev=>{ const b=ev.target.closest('[data-p]'); if(!b) return; const p=plansOf();
    if(b.dataset.p==='new'){ pushUndo(); addPlan('',true); } else { const i=+b.dataset.p; if(i===p.cur){ if(!i) return; const n=prompt('案の名前',p.list[i].name); if(n==null||!n.trim()) return; pushUndo(); p.list[i].name=n.trim().slice(0,30); drawPlanTabs(); markDirty(); return; } pushUndo(); usePlan(i); } commit(); drawTry(); });
  $('tp-del').onclick=()=>{ const p=plansOf(); if(!p.cur) return; const n=p.list[p.cur].name; pushUndo(); dropPlan(p.cur); commit(); drawTry(); toast('「'+n+'」を消しました（⌘Zで戻せます）'); };
  $('tp-cmp').onclick=showCompare;
}
function changedRows(){ // どの案がどの数字を変えたか
  const p=plansOf(), b=p.list[0].set, keys=Object.keys(b).filter(k=>p.list.some(x=>k in x.set)).map(k=>({q:punkey(k)})).filter(x=>x.q).map(x=>({si:x.q.si,a:x.q.a}));
  return groupInputs(keys).filter(g=>!/をまとめて$/.test(g.label)).map(g=>{ const c=doc.sheets[g.si].cells[g.cells[0]]||{}, fmt=c.fmt||(/%\s*$/.test(c.v||'')?'pct':'num'), f=v=>fmtNum(+v.toPrecision(6),fmt);
    return {label:g.label,fmt,vals:p.list.map(x=>g.cells.map(a=>{ const k=pkey(g.si,a); return readNum(k in x.set? x.set[k] : b[k]); })),text:v=>{ const lo=Math.min(...v),hi=Math.max(...v); return lo===hi? f(lo) : f(lo)+'〜'+f(hi); }}; }); }
function showCompare(){ const p=plansOf(); syncPlan(); if(p.list.length<2){ toast('つまみを動かすと、案ができます'); return; } const r=comparePlans(), ts=p.targets.map(targetInfo), ch=changedRows();
  openModal(`<h3>案を比べる</h3><div style="overflow:auto"><table class="cmp"><thead><tr><th></th>${p.list.map((x,i)=>`<th${i===p.cur?' class="on"':''}>${escHtml(x.name)}</th>`).join('')}</tr></thead><tbody>
    ${ts.map((t,j)=>t?`<tr><th>${escHtml(t.label)}</th>${r.map((q,i)=>`<td><b>${escHtml(q[j].d||'-')}</b>${i?`<small>${escHtml(diffText(t,q[j].v,r[0][j].v))}</small>`:''}</td>`).join('')}</tr>`:'').join('')}
    <tr class="sec"><th colspan="${p.list.length+1}">変えたところ</th></tr>
    ${ch.map(g=>`<tr><th>${escHtml(g.label)}</th>${g.vals.map((v,i)=>{ const same=i&&v.every((x,k)=>x===g.vals[0][k]); return `<td${same?' class="same"':''}>${same?'同じ':escHtml(g.text(v))}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button><button class="m-save" id="m-go">この比較をシートにする</button></div><div class="note" style="text-align:right">シートにすると、グラフやスライドに書き出せます</div>`,true);
  $('m-go').onclick=()=>{ closeModal(); compareSheet(r,ts,ch); }; }
function compareSheet(r,ts,ch){ const p=plansOf(); pushUndo(); const s=newSheet(uniqueSheetName('案の比較'),30,Math.max(10,p.list.length+3)); s.colW={0:280}; s.freeze={r:0,c:1}; tset(s,'A1','案の比較',{bold:1}); tset(s,'A3','見る数字',{bold:1,fill:'header'}); p.list.forEach((x,i)=>{ s.colW[i+1]=140; tset(s,addrOf(2,i+1),x.name,{bold:1,fill:'header',align:'r'}); });
  let n=3; ts.forEach((t,j)=>{ if(!t) return; tset(s,addrOf(n,0),t.label); r.forEach((q,i)=>{ const v=q[j].v; if(typeof v==='number') tset(s,addrOf(n,i+1),+v.toPrecision(12),{fmt:t.fmt||'num'}); else tset(s,addrOf(n,i+1),q[j].d,{align:'r'}); }); n++; });
  n++; tset(s,addrOf(n,0),'変えたところ',{bold:1,fill:'header'}); p.list.forEach((_,i)=>{ s.cells[addrOf(n,i+1)]={fill:'header'}; }); n++; ch.forEach(g=>{ tset(s,addrOf(n,0),g.label); g.vals.forEach((v,i)=>{ if(v.every(x=>x===v[0])) tset(s,addrOf(n,i+1),+v[0].toPrecision(12),{fmt:g.fmt}); else tset(s,addrOf(n,i+1),g.text(v),{align:'r'}); }); n++; });
  s.cells[addrOf(n+1,0)]={v:'この表は作った時点の数字です。案を変えたら作り直してください'}; doc.sheets.push(s); doc.active=doc.sheets.length-1; cur={r:0,c:0}; selA=null; toggleTry(false); recalc(); buildGrid(); markDirty(); toast('「'+s.name+'」を作りました'); }
function expandSet(set){ // AI用: {'B4':1200,'B4:M4':'x1.1'} → セルごとの値
  const o={}; for(const k in set){ const q=readRef(k); if(!q) throw new Error('セルを読めません: '+k); const m=/^[x×*]\s*([\d.]+)$/i.exec(String(set[k]).trim()); q.cells.forEach(a=>{ const raw=rawIn(q.si,a); if(/^=/.test(raw)) throw new Error('式のセルは変えられません: '+a); if(m){ if(raw!=='') o[pkey(q.si,a)]=rawLike(raw,readNum(raw)*+m[1]); } else o[pkey(q.si,a)]=String(set[k]); }); } return o; }
function compareSets(plans,targets){ recalc(); const ts=(targets&&targets.length? targets : plansOf().targets).map(t=>{ const q=readRef(t); if(!q) throw new Error('セルを読めません: '+t); return pkey(q.si,q.cells[0]); }), names=['元の案',...plans.map((p,i)=>p.name||'案'+(i+1))], r=evalSets([{},...plans.map(p=>expandSet(p.set||{}))],ts);
  return ts.map((k,j)=>{ const t=targetInfo(k); return {target:k,label:t?t.label:'',results:r.map((q,i)=>({plan:names[i],value:q[j].v&&q[j].v.e? q[j].v.e : q[j].v,display:q[j].d,...(i?{diff:diffText(t,q[j].v,r[0][j].v)}:{})}))}; }); }

// ==== 点検: もらった表・AIが作った表の、よくある間違いを見つける ====
//   見つけたことは {kind,si,a,msg,fix?:[[番地キー,新しい中身,書式?]…]}。直したセルは「変更」にも残る
const AU_KIND={err:'エラー',gap:'合計から漏れている数字',twice:'小計を二重に足している',odd:'並びの中で1つだけ違う式',text:'数字に見える文字',date:'日付に見える文字',vary:'表記ゆれ',blank:'空のセルを見ている式',bury:'式に埋もれた数字'};
const AU_WHY={err:'計算が止まっています',gap:'合計の範囲のすぐ隣に、足されていない数字があります',twice:'範囲の中に別の合計が入っています',odd:'前後と式の形が違うか、式の代わりに数字が入っています',text:'文字なので、合計に入りません',date:'文字なので、並べ替えや期間の集計に入りません',vary:'同じ言葉のつもりでも、別のものとして集計されます',blank:'0として計算されます',bury:'別のセルに出すと、逆算やつまみで動かせます'};
const PLAIN_NUM=new Set([0,1,2,3,4,7,10,12,24,30,31,52,60,100,365,1000,10000,1e6,1e8]);
function relForm(raw,r,c){ return mapOutsideQuotes(raw.slice(1),t=>t.replace(REF_RE,(m,d1,col,d2,row)=>'«'+(d2?'R'+row:'r'+(+row-1-r))+(d1?'C'+col:'c'+(colIndex(col)-c))+'»')); }
function astOf(raw){ try{ return parseFormula(raw.slice(1)); }catch(_){ return null; } }
function walkAst(nd,fn,up){ if(!nd) return; fn(nd,up); walkAst(nd.a&&nd.a.n?nd.a:null,fn,nd); walkAst(nd.b&&nd.b.n?nd.b:null,fn,nd); (nd.args||[]).forEach(x=>walkAst(x,fn,nd)); }
const UNIT_RE=/^([-−▲△+]?)\s*¥?\s*((?:[1-9][\d,]*|0)(?:\.\d+)?)\s*(円|個|人|名|件|本|枚|台|回|点|袋|箱|冊|時間|分|日|kg|g|km|m|cm)?$/i;
function audit(){ recalc(); const out=[], used=formulaRanges(), add=(kind,si,a,msg,fix)=>out.push({kind,si,a,msg,fix:fix||null,key:kind+'|'+pkey(si,a)+'|'+rawIn(si,a)});
  doc.sheets.forEach((s,si)=>{ const cs=s.cells, P={}, at=(r,c)=>P[r+','+c];
    for(const a in cs){ const raw=cs[a].v; if(raw==null||raw==='') continue; const p=parseAddr(a); if(!p) continue; P[p.r+','+p.c]={a,...p,raw,f:raw[0]==='=',v:vals[si+'!'+a],rel:raw[0]==='='? relForm(raw,p.r,p.c) : null}; }
    const buried=new Map(), cols={};
    for(const k in P){ const x=P[k], {a,r,c,raw,v}=x;
      if(x.f){ const ast=astOf(raw); let broken=false, blanks=[];
        if(ast) walkAst(ast,(nd,up)=>{
          if(nd.n==='ref'){ const t=resolveSheet(nd,si), b=(nd.v||'').replace(/\$/g,''); if(t>=0){ if(isErr(vals[t+'!'+b])) broken=true; if(rawIn(t,b)===''&&!isCovered(doc.sheets[t],b)&&!/\bIF|ISBLANK/.test(raw)) blanks.push((t===si?'':doc.sheets[t].name+'!')+b); } }
          if(nd.n==='range'){ const t=resolveSheet(nd,si); if(t>=0&&rangeAddrs(nd.a,nd.b).some(b=>isErr(vals[t+'!'+b]))) broken=true; }
          if((nd.n==='num'||nd.n==='pct')&&up&&up.n==='bin'&&/^[-+*\/]$/.test(up.op)){ const n=nd.n==='pct'? (nd.a.n==='num'?nd.a.v/100:null) : nd.v; if(n!=null&&!PLAIN_NUM.has(n)){ const lit=nd.n==='pct'? nd.a.v+'%' : String(n), q=lit+'|'+x.rel; if(!buried.has(q)) buried.set(q,{lit,cells:[]}); const g=buried.get(q).cells; if(!g.includes(a)) g.push(a); } }
          if(nd.n==='call'&&/^(SUM|AVERAGE|COUNT|MAX|MIN|SUBTOTAL)$/.test(nd.f)) for(const g of nd.args){ if(g.n!=='range'||resolveSheet(g,si)!==si) continue; const A=parseAddr(g.a),B=parseAddr(g.b), r1=Math.min(A.r,B.r),r2=Math.max(A.r,B.r),c1=Math.min(A.c,B.c),c2=Math.max(A.c,B.c), vert=c1===c2&&c===c1&&r>r2, hor=r1===r2&&r===r1&&c>c2;
            if(!(vert&&r2>r1)&&!(hor&&c2>c1)) continue; const num=(y,z)=>{ const q=at(y,z); return q&&typeof q.v==='number'&&!(cs[q.a].bold)&&!(q.f&&/\b(SUM|SUBTOTAL)\(/.test(q.raw))? q : null; };
            let last=null, miss=[]; if(vert) for(let y=r2+1;y<r&&num(y,c);y++){ last=num(y,c); miss.push(last.a); } else for(let z=c2+1;z<c&&num(r,z);z++){ last=num(r,z); miss.push(last.a); }
            if(last&&miss.length<=5){ const end=g.b, nw=raw.split(g.a+':'+g.b).join(g.a+':'+end.replace(/(\$?)([A-Z]+)(\$?)(\d+)/,(m,x1,_c,x2)=>x1+colName(last.c)+x2+(last.r+1))); add('gap',si,a,`${miss.join('、')} が ${nd.f}(${g.a}:${g.b}) に入っていません`,nw!==raw?[[pkey(si,a),nw]]:null); }
            if(nd.f==='SUM'){ const subs=rangeAddrs(g.a,g.b).filter(b=>{ const q=cs[b]&&cs[b].v; if(!q||!/^=\s*SUM\(/.test(q)) return false; const m=/^=\s*SUM\((\$?[A-Z]+\$?\d+):(\$?[A-Z]+\$?\d+)\)$/.exec(q); if(!m) return false; const q1=parseAddr(m[1]),q2=parseAddr(m[2]); return q1.r>=r1&&q2.r<=r2&&q1.c>=c1&&q2.c<=c2; }); if(subs.length) add('twice',si,a,`範囲の中の ${subs.join('、')} も合計です`); } } });
        if(isErr(v)&&!broken) add('err',si,a,`${v.e}　${({'#NAME?':'知らない関数か、書き間違いがあります','#REF!':'消えたセルを見ています','#DIV/0!':'0か空で割っています','#CYCLE!':'自分自身を見ています','#N/A':'探した値が見つかりません','#VALUE!':'文字を計算しようとしています','#NUM!':'計算できない数です'})[v.e]||''}`);
        if(blanks.length&&!isErr(v)) add('blank',si,a,`${[...new Set(blanks)].join('、')} が空です`); }
      if(!x.f&&typeof v==='string'){ const t=raw.normalize('NFKC').trim(), m=UNIT_RE.exec(t), near=[[r-1,c],[r+1,c],[r,c-1],[r,c+1]].some(([y,z])=>{ const q=at(y,z); return q&&typeof q.v==='number'; }), seen=used.some(u=>u.si===si&&r>=u.r1&&r<=u.r2&&c>=u.c1&&c<=u.c2);
        if(m&&(near||seen)&&m[3]!=='日'&&m[3]!=='分'){ const n=(m[1]&&m[1]!=='+'?'-':'')+m[2].replace(/,/g,''), near2=[cs[addrOf(Math.max(0,r-1),c)],cs[addrOf(r+1,c)]].map(q=>q&&q.fmt).find(Boolean); add('text',si,a,`「${raw.trim()}」${m[3]&&m[3]!=='円'?'（直すと単位の「'+m[3]+'」は消えます）':''}`,[[pkey(si,a),n,near2||null]]); }
        else if(readDate(raw)) add('date',si,a,`「${raw}」`,[[pkey(si,a),readDate(raw)]]);
        else if(raw.length<=30&&!isCovered(s,a)) (cols[c]||(cols[c]=[])).push(x); } }
    // 並びの中で1つだけ違う
    const flagged=new Set(); for(const k in P){ const x=P[k]; if(!x.f&&typeof x.v!=='number') continue; if(s.cells[x.a].fmt==='date'||DATE_RE.test(x.raw)) continue;
      for(const [dy,dx] of [[0,1],[1,0]]){ const p=at(x.r-dy,x.c-dx), n=at(x.r+dy,x.c+dx); if(!p||!n||!p.f||p.rel!==n.rel||x.rel===p.rel) continue; let cnt=0; for(const d of [-1,1]) for(let i=1;;i++){ const q=at(x.r+dy*d*i,x.c+dx*d*i); if(!q||q.rel!==p.rel) break; cnt++; }
        const u=at(x.r-dx,x.c-dy), w=at(x.r+dx,x.c+dy); if(cnt<3||flagged.has(x.a)||(x.f&&((u&&u.rel===x.rel)||(w&&w.rel===x.rel)))) continue; flagged.add(x.a); const nw='='+shiftRelative(p.raw.slice(1),dy,dx); add('odd',si,x.a,x.f?`ここは ${x.raw}、前後の形だと ${nw}`:`式の並びに数字 ${displayOfIn(si,x.a)} が直接入っています。前後の形だと ${nw}`,[[pkey(si,x.a),nw]]); } }
    for(const c in cols){ const g={}; cols[c].forEach(x=>{ const k=foldText(x.raw); (g[k]||(g[k]=[])).push(x); }); for(const k in g){ const cnt={}; g[k].forEach(x=>cnt[x.raw]=(cnt[x.raw]||0)+1); const ks=Object.keys(cnt); if(k===''||ks.length<2) continue; const best=ks.sort((p,q)=>cnt[q]-cnt[p]||(p!==p.trim())-(q!==q.trim())||p.length-q.length)[0]; g[k].filter(x=>x.raw!==best).forEach(x=>add('vary',si,x.a,`「${x.raw.replace(/ /g,'␣').replace(/　/g,'□')}」は「${best}」と同じもの？`,[[pkey(si,x.a),best]])); } }
    buried.forEach(b=>{ b.cells.sort((x,y)=>{ const p=parseAddr(x),q=parseAddr(y); return p.r-q.r||p.c-q.c; }); const p0=parseAddr(b.cells[0]), col=b.cells.length>1&&b.cells.every(x=>parseAddr(x).c===p0.c); b.lb=(col? headNear(si,p0.r,p0.c) : labelNear(si,p0.r,p0.c))||b.cells[0]; const o={kind:'bury',si,a:b.cells[0],msg:`${b.lit}${b.cells.length>1?'（'+b.cells.length+'か所）':''}　${b.lb}`,bury:b,fix:null}; o.key='bury|'+s.name+'|'+b.lit+'|'+b.lb; out.push(o); });
  });
  const ok=doc.okay||{}, rank=Object.keys(AU_KIND); return out.filter(x=>!ok[x.key]).sort((x,y)=>rank.indexOf(x.kind)-rank.indexOf(y.kind)||x.si-y.si); }
function unbury(x){ // 式の中の数字を「前提」の行へ出す
  const s=doc.sheets[x.si], cs=s.cells, H='前提（式から出した数字）'; let hr=-1, last=0; for(const a in cs){ const p=parseAddr(a); if(cs[a].v==null||cs[a].v==='') continue; last=Math.max(last,p.r); if(p.c===0&&cs[a].v===H) hr=p.r; }
  const put=[]; let r; if(hr<0){ hr=last+2; put.push([pkey(x.si,'A'+(hr+1)),H]); r=hr+1; } else { r=hr+1; while(rawIn(x.si,'A'+(r+1))!=='') r++; }
  const ref='$B$'+(r+1), lit=x.bury.lit.replace(/[.]/g,'\\.'), re=new RegExp('(^|[^A-Za-z0-9_$.:])'+lit+'(?![0-9.%A-Za-z:])','g'); put.push([pkey(x.si,'A'+(r+1)),(x.bury.lb||'式')+'の '+x.bury.lit],[pkey(x.si,'B'+(r+1)),x.bury.lit]);
  x.bury.cells.forEach(a=>{ const raw=rawIn(x.si,a), nw='='+mapOutsideQuotes(raw.slice(1),t=>t.replace(re,(m,h)=>h+ref)); if(nw!==raw) put.push([pkey(x.si,a),nw]); }); s.rows=Math.max(s.rows,r+4); return put; }
function applyFixes(list){ // 直して、元の中身を「変更」に残す
  const rv=reviewOf(); pushUndo(); for(const x of list){ for(const [k,raw,fmt] of x.bury? unbury(x) : x.fix||[]){ if(!(k in rv.cells)) rv.cells[k]={o:getRaw(k)}; putRaw(k,raw); if(fmt){ const q=punkey(k); doc.sheets[q.si].cells[q.a].fmt=fmt; } } } const grid=sheet().rows!==tbody().rows.length; commit(); if(grid) buildGrid(); }

// ==== 変更: AIや点検が直したセルを、前の中身と並べて見せる ====
//   doc.review={by, cells:{'シート!B4':{o:前の中身}}, added:[足したシート名]}。採用＝ここから消す／取り消し＝前の中身へ戻す
function reviewOf(){ if(!doc.review||!doc.review.cells) doc.review={cells:{}}; return doc.review; }
function changes(){ const rv=doc.review; if(!rv||!rv.cells) return []; const o=[]; for(const k in rv.cells){ const q=punkey(k); if(!q){ delete rv.cells[k]; continue; } const now=getRaw(k), old=String(rv.cells[k].o??''); if(now===old) continue; o.push({k,...q,old,now}); } return o.sort((x,y)=>{ const p=parseAddr(x.a),q=parseAddr(y.a); return x.si-y.si||p.r-q.r||p.c-q.c; }); }
function accept(ks){ ks.forEach(k=>delete doc.review.cells[k]); }
function reject(ks){ ks.forEach(k=>{ putRaw(k,String(doc.review.cells[k].o??'')); delete doc.review.cells[k]; }); }
function sameNum(x,y){ const f=t=>/^-?[¥]?-?[\d,]*\.?\d+%?$/.test(t)? readNum(t) : NaN; return Math.abs(f(x)-f(y))<1e-12*Math.max(1,Math.abs(f(x))); }   // 「3%」と「0.03」は同じ
function diffDocs(old,now){ const cells={}, added=[]; now.sheets.forEach(s=>{ const t=old.sheets.find(x=>x.name===s.name); if(!t){ added.push(s.name); return; } for(const a of new Set([...Object.keys(t.cells),...Object.keys(s.cells)])){ const x=String((t.cells[a]||{}).v??''), y=String((s.cells[a]||{}).v??''); if(x!==y&&!sameNum(x,y)) cells[s.name+'!'+a]={o:x}; } }); return {cells,added,by:'前の版との違い'}; }
function remapKeys(mv){ const rv=doc.review; if(rv&&rv.cells){ const o={}; for(const k in rv.cells){ const n=mv(k); if(n) o[n]=rv.cells[k]; } rv.cells=o; } }

// 右の欄
let chkTab='find', chkList=[], marked=[], chkTimer=0;
function chkOpen(){ const e=$('chkp'); return !!e&&!e.hidden; }
function toggleCheck(on,tab){ if(READONLY||REVIEW) return; if(editing) endEdit(true); const e=$('chkp'); on=on==null? e.hidden : on; if(on&&tryOpen()) toggleTry(false); if(tab) chkTab=tab; e.hidden=!on; document.body.classList.toggle('ck-try',on); $('fchk').classList.toggle('on',on); if(on) drawCheck(); else paintMarks(); applyFreeze(); }
function badge(){ const n=changes().length, b=$('fchk'); if(b) b.textContent=n? '変更 '+n : '点検'; return n; }
function cellLabel(si,a){ const p=parseAddr(a), t=labelNear(si,p.r,p.c); let h=''; for(let y=p.r-1;y>=0;y--){ const v=vals[si+'!'+addrOf(y,p.c)]; if(v==null||v==='') break; if(typeof v==='string') h=v.trim(); } return [t,h&&h!==t&&h.length<14?h:''].filter(Boolean).join('・'); }
function drawCheck(){ const n=badge(); if(!chkOpen()) { paintMarks(); return; } chkList=audit(); const b=$('ck-body'), ch=changes(), top=b.scrollTop; $('ck-tabs').innerHTML=`<button data-t="find"${chkTab==='find'?' class="on"':''}>見つけたこと ${chkList.length}</button><button data-t="chg"${chkTab==='chg'?' class="on"':''}>変更 ${n}</button>`; const where=(si,a)=>(doc.sheets.length>1? doc.sheets[si].name+' ' : '')+a;
  if(chkTab==='find'){ const ks=Object.keys(AU_KIND).filter(k=>chkList.some(x=>x.kind===k)); b.innerHTML=ks.length? ks.map(k=>{ const l=chkList.map((x,i)=>({x,i})).filter(o=>o.x.kind===k), f=l.some(o=>o.x.fix||o.x.bury);
      return `<section><h4>${AU_KIND[k]}<span>${l.length}</span>${f&&l.length>1&&k!=='vary'?`<button class="fbtn" data-all="${k}">まとめて直す</button>`:''}</h4><p>${AU_WHY[k]}</p>${l.slice(0,40).map(({x,i})=>`<div class="ck-i" data-i="${i}"><button class="ck-go"><b>${escHtml(where(x.si,x.a))}</b> ${escHtml(x.kind==='bury'?'':cellLabel(x.si,x.a))}<span>${escHtml(x.msg)}</span></button><div>${x.fix?`<button class="fbtn" data-fix="${i}">直す</button>`:x.bury?`<button class="fbtn" data-fix="${i}">前提に出す</button>`:''}<button class="fbtn" data-ok="${i}" title="これは間違いではないので、次から出さない">これでよい</button></div></div>`).join('')}${l.length>40?`<p>ほか${l.length-40}件</p>`:''}</section>`; }).join('') : '<p>気になるところは見つかりませんでした。</p>';
    b.innerHTML+=`<p style="margin-top:16px">見つけられるのは形の間違いだけです。数字そのものが正しいかは分かりません。${Object.keys(doc.okay||{}).length?'<br><button class="fbtn" id="ck-reset">「これでよい」にした'+Object.keys(doc.okay).length+'件を戻す</button>':''}</p>`; }
  else{ const add=((doc.review||{}).added||[]).filter(x=>sheetIdx(x)>=0), f=r=>r===''?'（空）':r; b.innerHTML=(ch.length? `<p>${escHtml((doc.review.by||'')+(doc.review.by?'。':''))}色の付いたセルが、変わったところです。</p><div class="ck-all"><button class="m-save fbtn" id="ck-acc">全部採用</button><button class="fbtn" id="ck-rej">全部取り消す</button></div>`:'<p>確かめていない変更はありません。AIや点検が直したセルが、ここに並びます。</p>')
      +(add.length?`<p>足されたシート: ${escHtml(add.join('、'))}</p>`:'')+ch.slice(0,200).map(x=>`<div class="ck-i" data-k="${escHtml(x.k)}"><button class="ck-go"><b>${escHtml(where(x.si,x.a))}</b> ${escHtml(cellLabel(x.si,x.a))}<span><s>${escHtml(f(x.old))}</s> → ${escHtml(f(x.now))}</span></button><div><button class="fbtn" data-acc="1">採用</button><button class="fbtn" data-rej="1">取り消す</button></div></div>`).join('')+(ch.length>200?`<p>ほか${ch.length-200}件</p>`:'')
      +`<p style="margin-top:16px"><button class="fbtn" id="ck-file">別の版と比べる…</button><br>前に保存したファイル（.calc.json か .xlsx）を選ぶと、今の表との違いが並びます。</p>`; }
  b.scrollTop=top; paintMarks(); }
function paintMarks(){ marked.forEach(td=>{ td.classList.remove('rv','au'); if(td.dataset.rv){ td.title=''; delete td.dataset.rv; } }); marked=[]; const tb=tbody(); if(!tb) return; const put=(a,c,t)=>{ const p=parseAddr(masterOf(sheet(),a)), td=tb.rows[p.r]&&tb.rows[p.r].cells[p.c+1]; if(!td) return; td.classList.add(c); if(t){ td.title=t; td.dataset.rv='1'; } marked.push(td); };
  for(const x of changes()) if(x.si===doc.active) put(x.a,'rv','前: '+(x.old===''?'（空）':x.old)); if(chkOpen()&&chkTab==='find') for(const x of chkList) if(x.si===doc.active) put(x.a,'au'); }
function laterCheck(){ clearTimeout(chkTimer); chkTimer=setTimeout(()=>{ badge(); if(chkOpen()) drawCheck(); },250); }
function goCell(si,a){ if(si!==doc.active) switchSheet(si); const p=parseAddr(masterOf(sheet(),a)); cur={r:p.r,c:p.c}; selA=null; paintSel(); scrollToCur(); }
function wireCheck(){ if(!$('chkp')) return; $('fchk').onclick=()=>toggleCheck(null,changes().length&&!chkOpen()?'chg':undefined); $('ck-close').onclick=()=>toggleCheck(false); $('ck-tabs').onclick=e=>{ const b=e.target.closest('[data-t]'); if(b){ chkTab=b.dataset.t; drawCheck(); } };
  $('ck-body').onclick=e=>{ const t=e.target, it=t.closest('.ck-i'), d=t.dataset;
    if(d.fix){ const x=chkList[+d.fix]; applyFixes([x]); goCell(x.si,x.a); toast('直しました。前の中身は「変更」で見られます'); } else if(d.all){ const l=chkList.filter(x=>x.kind===d.all&&(x.fix||x.bury)); applyFixes(l); toast(l.length+'件を直しました。前の中身は「変更」で見られます'); }
    else if(d.ok){ pushUndo(); (doc.okay||(doc.okay={}))[chkList[+d.ok].key]=1; markDirty(); } else if(t.id==='ck-reset'){ pushUndo(); delete doc.okay; markDirty(); }
    else if(d.acc||d.rej){ pushUndo(); (d.acc? accept : reject)([it.dataset.k]); commit(); } else if(t.id==='ck-acc'||t.id==='ck-rej'){ const ks=changes().map(x=>x.k); pushUndo(); (t.id==='ck-acc'? accept : reject)(ks); if(t.id==='ck-acc') delete doc.review; commit(); toast(ks.length+'件を'+(t.id==='ck-acc'?'採用しました':'取り消しました')+'（⌘Zで戻せます）'); }
    else if(t.id==='ck-file'){ compareFile(); return; } else if(t.closest('.ck-go')){ if(it.dataset.k){ const q=punkey(it.dataset.k); goCell(q.si,q.a); } else { const x=chkList[+it.dataset.i]; goCell(x.si,x.a); } return; } else return; drawCheck(); }; }
function compareFile(){ const i=document.createElement('input'); i.type='file'; i.accept='.json,.xlsx,.xlsm'; i.onchange=async()=>{ const f=i.files[0]; if(!f) return; const buf=await f.arrayBuffer(); let old=null;
    if(/\.json$/i.test(f.name)){ try{ old=normalizeDoc(JSON.parse(decodeText(buf))); }catch(_){ } } else { const keep=doc, u=undoStack.slice(), d=dirty, h=saveFileHandle, li=lastImport; if(importXlsxArrayBuffer(f.name,buf,true)) old=doc; closeModal(); doc=keep; undoStack=u; dirty=d; saveFileHandle=h; lastImport=li; astCache.clear(); recalc(); buildGrid(); setName(doc.name); setSaveStatus('復旧: ブラウザ内'); }
    if(!old||!old.sheets){ alert('CalcKitかExcelのファイルを選んでください'); return; } pushUndo(); doc.review=diffDocs(old,doc); doc.review.by='「'+f.name+'」との違い'; markDirty(); chkTab='chg'; drawCheck(); const n=changes().length; toast(n? n+'か所が違います' : '中身は同じです'); }; i.click(); }

// ==== .xlsx に見た目を書き込む（同梱のライブラリは値と数式だけなので、できたファイルの中へ足す） ====
//   太字・文字色・塗り・揃え・折り返し・上の罫線・条件付き書式・入力候補・見出しの固定
function styleBook(bytes,zs,split){
  const Z=XLSX.CFB, zip=Z.read(new Uint8Array(bytes),{type:'array'}), NS='http://schemas.openxmlformats.org/spreadsheetml/2006/main', dec=new TextDecoder(), enc=new TextEncoder(), rgb=h=>'FF'+h.slice(1).toUpperCase();
  const pool=first=>{ const m=new Map(first.map((x,i)=>[x,i])); return {id(x){ if(!m.has(x)) m.set(x,m.size); return m.get(x); },get list(){ return [...m.keys()]; }}; };
  const font=(b,c)=>`<font>${b?'<b/>':''}<sz val="11"/>${c?`<color rgb="${rgb(c)}"/>`:'<color theme="1"/>'}<name val="游ゴシック"/><family val="2"/><charset val="128"/></font>`, none='<border><left/><right/><top/><bottom/><diagonal/></border>';
  const fonts=pool([font()]), fills=pool(['<fill><patternFill patternType="none"/></fill>','<fill><patternFill patternType="gray125"/></fill>']), borders=pool([none]), nums=pool([]), xfs=pool(['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"><alignment vertical="center"/></xf>']), dxfs=pool([]);
  const xf=(c,z,o)=>{ const bg=c.bg||(c.fill&&XLS_FILL[c.fill])||'', f=fonts.id(font(c.bold||c.fill,(o&&o.gray)||c.color||'')), l=bg&&/^#[0-9a-f]{6}$/i.test(bg)? fills.id(`<fill><patternFill patternType="solid"><fgColor rgb="${rgb(bg)}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const b=c.borderTop? borders.id(`<border><left/><right/><top style="${c.borderTop==='major'?'medium':'thin'}"><color rgb="${c.borderTop==='major'?'FF21537F':'FF718096'}"/></top><bottom/><diagonal/></border>`) : 0, h=(o&&o.h)||{l:'left',c:'center',r:'right'}[c.align], v={t:'top',m:'center',b:'bottom'}[c.valign]||'center', n=z? 164+nums.id(z) : 0;
    return xfs.id(`<xf numFmtId="${n}" fontId="${f}" fillId="${l}" borderId="${b}" xfId="0"${n?' applyNumberFormat="1"':''} applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment${h?` horizontal="${h}"`:''} vertical="${v}"${c.wrap?' wrapText="1"':''}/></xf>`); };
  doc.sheets.forEach((s,si)=>{ const ent=Z.find(zip,'/xl/worksheets/sheet'+(si+1)+'.xml'); if(!ent) return; const d=new DOMParser().parseFromString(dec.decode(new Uint8Array(ent.content)),'application/xml'), root=d.documentElement, data=root.getElementsByTagNameNS(NS,'sheetData')[0], el=(n,at)=>{ const e=d.createElementNS(NS,n); for(const k in at||{}) if(at[k]!=null) e.setAttribute(k,at[k]); return e; };
    const rows=new Map(), cells=new Map(); for(const r of data.getElementsByTagNameNS(NS,'row')) rows.set(+r.getAttribute('r'),r); for(const c of data.getElementsByTagNameNS(NS,'c')) cells.set(c.getAttribute('r'),c);
    const rowOf=n=>{ if(rows.has(n)) return rows.get(n); const r=el('row',{r:n}); let nx=null; for(const k of [...rows.keys()].sort((a,b)=>a-b)) if(k>n){ nx=rows.get(k); break; } data.insertBefore(r,nx); rows.set(n,r); return r; };
    const cellOf=a=>{ if(cells.has(a)) return cells.get(a); const p=parseAddr(a), r=rowOf(p.r+1), c=el('c',{r:a}); let nx=null; for(const q of r.children) if(parseAddr(q.getAttribute('r')).c>p.c){ nx=q; break; } r.insertBefore(c,nx); cells.set(a,c); return c; };
    const fill=exportFills(si,split), look=new Map(); for(const a in s.cells){ if(parseAddr(a)) look.set(a,[s.cells[a],null]); } fill.forEach((m,a)=>look.set(a,[{...s.cells[m],...(s.cells[a]&&s.cells[a].bg?{bg:s.cells[a].bg}:{})},split?{gray:'#8795A8'}:null]));
    for(const g of s.merges||[]){ const m=s.cells[addrOf(g.r1,g.c1)]||{}; for(let r=g.r1;r<=g.r2;r++) for(let c=g.c1;c<=g.c2;c++){ const a=addrOf(r,c); if(split&&g.r1===g.r2&&m.align==='c') look.set(a,[{...m,...(c>g.c1?{wrap:0}:{})},{h:'centerContinuous'}]); else if(!look.has(a)) look.set(a,[{bg:m.bg,fill:m.fill,borderTop:r===g.r1?m.borderTop:null},null]); } }
    cells.forEach((c,a)=>{ if(!look.has(a)) c.removeAttribute('s'); }); look.forEach(([c,o],a)=>{ const z=zs[si][a]; if(!cells.has(a)&&!(c.bg||c.fill||c.borderTop)) return; const id=xf(c,z,o); if(id) cellOf(a).setAttribute('s',id); else if(cells.has(a)) cells.get(a).removeAttribute('s'); });
    for(const c of cells.values()) if(!c.hasAttribute('s')) c.setAttribute('s',0);
    const f=s.freeze; if(f&&(f.r||f.c)){ const v=root.getElementsByTagNameNS(NS,'sheetView')[0]; v.textContent=''; const pane=f.r&&f.c?'bottomRight':f.r?'bottomLeft':'topRight'; v.appendChild(el('pane',{xSplit:f.c||null,ySplit:f.r||null,topLeftCell:addrOf(f.r||0,f.c||0),activePane:pane,state:'frozen'})); v.appendChild(el('selection',{pane})); }
    const after=[...root.children].filter(x=>['ignoredErrors','pageMargins','legacyDrawing','hyperlinks','printOptions','pageSetup','drawing'].includes(x.localName))[0]||null; const esc1=t=>'"'+String(t).replace(/"/g,'""')+'"';
    const R=s.condfmt||[]; R.forEach((r,i)=>{ const g=r.range; if(!g) return; const tl=addrOf(g.r1,g.c1), w=el('conditionalFormatting',{sqref:tl+':'+addrOf(g.r2,g.c2)}), pr=R.length-i;
      if(r.kind==='databar'){ const u=el('cfRule',{type:'dataBar',priority:pr}), b=el('dataBar'); b.append(el('cfvo',{type:'min'}),el('cfvo',{type:'max'}),el('color',{rgb:rgb(r.barColor||'#9cc3ea')})); u.append(b); w.append(u); }
      else{ const dx=dxfs.id(`<dxf>${r.color||r.bold?`<font>${r.bold?'<b/>':''}${r.color?`<color rgb="${rgb(r.color)}"/>`:''}</font>`:''}${r.bg?`<fill><patternFill patternType="solid"><fgColor rgb="${rgb(r.bg)}"/><bgColor rgb="${rgb(r.bg)}"/></patternFill></fill>`:''}</dxf>`), fm=(t,x)=>{ const u=el('cfRule',t); x.forEach(y=>{ const e=el('formula'); e.textContent=y; u.append(e); }); w.append(u); }, b={dxfId:dx,priority:pr};
        if(r.op==='between') fm({type:'cellIs',...b,operator:'between'},[r.v1,r.v2]); else if(r.op==='contains') fm({type:'containsText',...b,operator:'containsText',text:r.text||''},[`NOT(ISERROR(SEARCH(${esc1(r.text||'')},${tl})))`]); else if(r.op==='empty') fm({type:'containsBlanks',...b},[`LEN(TRIM(${tl}))=0`]); else fm({type:'cellIs',...b,operator:r.op==='<='?'lessThanOrEqual':'greaterThanOrEqual'},[r.v1??0]); }
      root.insertBefore(w,after); });
    const ov=new Map(); for(const a in s.cells){ const o=s.cells[a].opts; if(o&&o.length){ const k='"'+o.join(',')+'"'; if(k.length<=257&&!o.some(x=>/[,"]/.test(x))){ if(!ov.has(k)) ov.set(k,[]); ov.get(k).push(parseAddr(a)); } } }
    if(ov.size){ const w=el('dataValidations',{count:ov.size}); ov.forEach((ps,k)=>{ ps.sort((a,b)=>a.c-b.c||a.r-b.r); const q=[]; for(const p of ps){ const l=q[q.length-1]; if(l&&l.c===p.c&&l.r2===p.r-1) l.r2=p.r; else q.push({c:p.c,r1:p.r,r2:p.r}); } const v=el('dataValidation',{type:'list',allowBlank:1,showErrorMessage:0,sqref:q.map(x=>addrOf(x.r1,x.c)+(x.r2>x.r1?':'+addrOf(x.r2,x.c):'')).join(' ')}), e=el('formula1'); e.textContent=k; v.append(e); w.append(v); }); root.insertBefore(w,after); }
    ent.content=enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'+new XMLSerializer().serializeToString(root)); ent.size=ent.content.length; });
  const wrap=(t,l,x)=>`<${t} count="${l.length}"${x||''}>${l.join('')}</${t}>`, st=Z.find(zip,'/xl/styles.xml');
  st.content=enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="'+NS+'">'+(nums.list.length? wrap('numFmts',nums.list.map((z,i)=>`<numFmt numFmtId="${164+i}" formatCode="${xmlEsc(z)}"/>`)):'')+wrap('fonts',fonts.list)+wrap('fills',fills.list)+wrap('borders',borders.list)+'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'+wrap('cellXfs',xfs.list)+'<cellStyles count="1"><cellStyle name="標準" xfId="0" builtinId="0"/></cellStyles>'+wrap('dxfs',dxfs.list)+'<tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleMedium4"/></styleSheet>'); st.size=st.content.length;
  return new Uint8Array(Z.write(zip,{fileType:'zip',type:'array',compression:true}));
}

// ==== グラフ: 見た目は SlideKit と同じ部品で描く。スライドにすると PowerPoint のグラフになる ====
const TOTAL_RE=/(合計|小計|総計|^計$|^total$)/i;
function buildChartSpec(type,names,title,labels){ // names=出す系列（省略は自動）
  const d=buildChartData(); let ser=d.series;
  if(names) ser=ser.filter(s=>names.indexOf(s.name)>=0);
  else if(ser.length>5){ const b=ser.filter(s=>s.bold); ser=(b.length? b : ser).slice(0,4); }   // 多い表は太字の行（合計や利益）だけ
  const spec={type:type||'column',unit:d.unit||(ser.length&&ser.every(s=>s.yen)?'円':''),categories:d.labels.map(String),series:ser.map(s=>({name:s.name,values:s.values}))};
  if(type==='pie'&&!names&&ser.length>1){ const q=d.series.filter(s=>!TOTAL_RE.test(s.name)); if(q.length) ser=q; }   // 内訳と合計を足すと二重になる
  if(title) spec.title=title;
  if(labels===false||(labels==null&&type==='line'&&ser.length>1)) spec.labels=false;
  if(spec.type==='pie'){ const one=ser.length===1, it=(one? d.labels.map((l,i)=>[String(l),ser[0].values[i]]) : ser.map(s=>[s.name,s.values.reduce((x,y)=>x+y,0)])).filter(x=>x[1]>0);
    spec.categories=it.map(x=>x[0]); spec.series=[{name:one? ser[0].name : '合計',values:it.map(x=>Math.round(x[1]*100)/100)}]; }
  if(!spec.unit) delete spec.unit; return spec;
}
function buildChartSlideHtml(spec){
  const s={...spec}, t=s.title||doc.name; delete s.title;
  return slidePage(`<div data-x="64" data-y="116" data-w="1152" data-h="540" data-font-size="16" data-chart="${escHtml(JSON.stringify(s))}" style="position:absolute;left:64px;top:116px;width:1152px;height:540px"></div>`,t);
}
function loadChartLib(){ return window.SlideKitChart? Promise.resolve() : new Promise((ok,ng)=>{ const s=document.createElement('script'); s.src='../SlideKit/slidekit-chart.js'; s.onload=ok; s.onerror=()=>ng(new Error('SlideKitのフォルダが見つからず、グラフを描けません')); document.head.appendChild(s); }); }
function svgFile(el,title){ const s=el.querySelector('svg').cloneNode(true), w=+s.getAttribute('width'), h=+s.getAttribute('height');
  if(title){ s.setAttribute('height',h+40); s.setAttribute('viewBox',`0 -40 ${w} ${h+40}`); const t=document.createElementNS('http://www.w3.org/2000/svg','text');
    for(const [k,v] of Object.entries({x:w/2,y:-16,'font-size':18,'font-weight':700,'text-anchor':'middle',fill:'#183251'})) t.setAttribute(k,v); t.textContent=title; s.prepend(t); }
  s.style.fontFamily="'Hiragino Sans','Yu Gothic','Noto Sans JP',sans-serif"; return new XMLSerializer().serializeToString(s); }
function showChartModal(){
  if(READONLY||REVIEW) return; if(editing) endEdit(true);
  const d=buildChartData(); if(!d.series.length||!d.labels.length){ toast('数字の入った範囲を選んでから押してください'); return; }
  const T={column:'縦棒',stacked:'積み上げ',line:'折れ線',bar:'横棒',pie:'円'}, on=new Set(buildChartSpec('column').series.map(s=>s.name)); let type=d.labels.length>6? 'line' : 'column', spec=null;
  openModal(`<h3>グラフ</h3><div class="ch-types">${Object.keys(T).map(k=>`<button type="button" class="fbtn" data-t="${k}">${T[k]}</button>`).join('')}</div>
    <input id="ch-title" aria-label="グラフの題" value="${escHtml(doc.name)}"><div class="ch-sers">${d.series.map((s,i)=>`<label><input type="checkbox" data-s="${i}"${on.has(s.name)?' checked':''}>${escHtml(s.name)}</label>`).join('')}</div>
    <label class="chk" style="margin-top:6px"><input type="checkbox" id="ch-lab"${type==='line'&&on.size>1?'':' checked'}>数値を出す</label>
    <div id="chart-host"><div id="chart-view" data-font-size="14"></div></div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button><button id="ch-svg">SVG</button><button id="ch-png">画像（PNG）</button><button class="m-save" id="ch-slide">スライドにする</button></div>
    <div class="note" style="text-align:right">スライドはSlideKitで編集でき、PowerPointでも数値を直せるグラフになります</div>`,true);
  const draw=()=>{ const v=$('chart-view'); if(!v) return; const names=[...$('modal').querySelectorAll('[data-s]:checked')].map(x=>d.series[+x.dataset.s].name);
    $('modal').querySelectorAll('[data-t]').forEach(b=>b.classList.toggle('on',b.dataset.t===type));
    spec=names.length? buildChartSpec(type,names,$('ch-title').value.trim(),$('ch-lab').checked) : null; ['ch-svg','ch-png','ch-slide'].forEach(i=>$(i).disabled=!spec);
    if(!spec){ v.textContent=''; return; } v.setAttribute('data-chart',JSON.stringify(spec)); window.SlideKitChart.render(v); };
  $('modal').querySelectorAll('[data-t]').forEach(b=>b.onclick=()=>{ type=b.dataset.t;
    if(type==='pie'||type==='stacked'){ const q=[...$('modal').querySelectorAll('[data-s]:checked')], parts=q.filter(x=>!TOTAL_RE.test(d.series[+x.dataset.s].name)); if(parts.length) q.forEach(x=>x.checked=parts.includes(x)); }   // 内訳に合計を混ぜない
    draw(); }); $('modal').querySelectorAll('[data-s]').forEach(b=>b.onchange=draw); $('ch-title').oninput=draw; $('ch-lab').onchange=draw;
  const name=()=>($('ch-title').value.trim()||doc.name)+'-グラフ';
  $('ch-slide').onclick=()=>{ download(name()+'.html',buildChartSlideHtml(spec),'text/html'); closeModal(); };
  $('ch-svg').onclick=()=>download(name()+'.svg',svgFile($('chart-view'),$('ch-title').value.trim()),'image/svg+xml');
  $('ch-png').onclick=()=>{ const v=$('chart-view'), n=name(), w=v.offsetWidth, t=$('ch-title').value.trim(), h=v.offsetHeight+(t?40:0), im=new Image(); im.onload=()=>{ const c=document.createElement('canvas'); c.width=w*2; c.height=h*2; const g=c.getContext('2d'); g.fillStyle='#fff'; g.fillRect(0,0,c.width,c.height); g.drawImage(im,0,0,c.width,c.height); c.toBlob(b=>download(n+'.png',b,'image/png')); };
    im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svgFile(v,t)); };
  loadChartLib().then(draw,e=>{ closeModal(); toast(e.message); });
}

// ==== コンテキストメニュー（行/列操作） ====
function showCtx(x,y,items){
  const el=$('ctx');
  el.innerHTML=items.map((it,i)=>it==='-'?'<div class="cx-sep"></div>':`<button data-i="${i}">${it.label}</button>`).join('');
  el.style.left=Math.min(x,innerWidth-200)+'px'; el.style.top=Math.min(y,innerHeight-items.length*32)+'px';
  el.style.display='block';
  el.onclick=e=>{ const b=e.target.closest('button'); if(!b)return;
    hideCtx(); items[+b.dataset.i].fn(); };
}
function hideCtx(){ $('ctx').style.display='none'; }

// ==== フィル（式コピー・連番・日付シリーズ） ====
function performFill(base,dir,count,alt){
  if(READONLY)return false;
  if(count<=0) return false;
  pushUndo();
  const vert=(dir==='down'||dir==='up');
  const sign=(dir==='down'||dir==='right')?1:-1;
  const L=vert? base.r2-base.r1+1 : base.c2-base.c1+1;
  const lanes=[]; if(vert){ for(let c=base.c1;c<=base.c2;c++)lanes.push(c); }
  else { for(let r=base.r1;r<=base.r2;r++)lanes.push(r); }
  let grew=false;
  for(const lane of lanes){
    const pat=[];
    for(let i=0;i<L;i++){
      const r=vert? base.r1+i : lane, c=vert? lane : base.c1+i;
      pat.push({r,c,a:addrOf(r,c)});
    }
    const vs=pat.map(p=>V(p.a)), raws=pat.map(p=>rawOf(p.a));
    const isDate=i=>{ const cl=sheet().cells[pat[i].a];
      return typeof vs[i]==='number'&&((cl&&cl.fmt==='date')||DATE_RE.test(raws[i])); };
    const allDate=pat.every((_,i)=>isDate(i)&&raws[i]!=='');
    const numSeries=L>1&&raws.every((rw,i)=>rw!==''&&rw[0]!=='='&&typeof vs[i]==='number');
    const delta=(L>1&&(numSeries||allDate))? (vs[L-1]-vs[0])/(L-1) : 0;
    for(let k=0;k<count;k++){
      const off=sign>0? L+k : -(k+1);
      const tr=vert? base.r1+off : lane, tc=vert? lane : base.c1+off;
      if(tr<0||tc<0) continue;
      grew=ensureSize(tr,tc)||grew;
      const pi=sign>0? k%L : (L-1)-(k%L);
      const src=pat[pi], raw=raws[pi], srcCell=sheet().cells[src.a];
      let out;
      if(L>1&&(numSeries||allDate)){
        const v=sign>0? vs[L-1]+delta*(k+1) : vs[0]-delta*(k+1);
        out=allDate? serialToYMD(v) : String(+v.toFixed(10));
      }else if(raw&&raw[0]==='='){
        out='='+shiftRelative(raw.slice(1),tr-src.r,tc-src.c);
      }else if(L===1&&allDate){
        out=serialToYMD(vs[0]+sign*(k+1));
      }else if(L===1&&typeof vs[0]==='number'&&raw!==''){
        // 単一の数値はコピー（1セルでは連番かコピーか分からない・Excelと同じ）。
        // 連番にしたい時は1,2の2セルで傾きを作るか、⌥(Option)ドラッグで+1連番
        out=alt? String(vs[0]+sign*(k+1)) : raw;
      }else{
        const mMon=/^(\d{1,2})月$/.exec(raw||'');
        const mNum=/^(.*?)(\d+)$/.exec(raw||'');
        if(mMon) out=(((+mMon[1]-1+sign*(k+1))%12)+12)%12+1+'月';
        else if(mNum&&typeof vs[pi]!=='number') out=mNum[1]+(parseInt(mNum[2],10)+sign*(k+1));
        else out=raw;                       // その他はコピー
      }
      setRaw(addrOf(tr,tc),out);
      if(srcCell&&(srcCell.fmt||srcCell.bold||srcCell.align||srcCell.valign||srcCell.opts||srcCell.wrap)){
        const d2=sheet().cells[addrOf(tr,tc)]||(sheet().cells[addrOf(tr,tc)]={});
        if(srcCell.fmt)d2.fmt=srcCell.fmt; if(srcCell.bold)d2.bold=1;
        if(srcCell.wrap)d2.wrap=1;
        if(srcCell.align)d2.align=srcCell.align; if(srcCell.valign)d2.valign=srcCell.valign;
        if(srcCell.opts)d2.opts=[...srcCell.opts];
      }
    }
  }
  // 選択をフィル結果全体に広げる
  if(vert){ selA={r:base.r1,c:base.c1}; cur={r:base.r2,c:base.c2};
    if(sign>0)cur.r=base.r2+count; else selA.r=base.r1-count; }
  else { selA={r:base.r1,c:base.c1}; cur={r:base.r2,c:base.c2};
    if(sign>0)cur.c=base.c2+count; else selA.c=base.c1-count; }
  astCache.clear(); recalc();
  if(grew) buildGrid(); else refreshCells();
  markDirty();
  return true;
}

// ==== 並べ替え（選択範囲を指定列でソート・先頭行はヘッダなら除外） ====
function sortRange(byCol,asc,fixedRange,skipHeader){
  if(READONLY)return false;
  let s=fixedRange||selRange();
  if(!fixedRange&&s.r1===s.r2&&s.c1===s.c2) s=usedRange();
  if(byCol<s.c1||byCol>s.c2) return false;
  let start=s.r1;
  if(skipHeader) start=s.r1+1;
  else {
    const headV=V(addrOf(s.r1,byCol));
    let numBelow=0;
    for(let r=s.r1+1;r<=s.r2;r++) if(typeof V(addrOf(r,byCol))==='number') numBelow++;
    if(typeof headV!=='number'&&numBelow>0) start=s.r1+1;
  }
  const idx=[]; for(let r=start;r<=s.r2;r++) idx.push(r);
  idx.sort((a,b)=>{
    const va=V(addrOf(a,byCol)), vb=V(addrOf(b,byCol));
    const ea=(va==null||va===''), eb=(vb==null||vb==='');
    if(ea&&eb)return 0; if(ea)return 1; if(eb)return -1;   // 空セルは常に最後
    let cmp;
    if(typeof va==='number'&&typeof vb==='number') cmp=va-vb;
    else if(typeof va==='number') cmp=-1;
    else if(typeof vb==='number') cmp=1;
    else cmp=String(va).localeCompare(String(vb),'ja');
    return asc? cmp : -cmp;
  });
  pushUndo();
  const tangled=(sheet().merges||[]).filter(g=>overlaps(g,{r1:start,r2:s.r2,c1:s.c1,c2:s.c2})); tangled.forEach(g=>splitMerge(sheet(),doc.active,g));   // 結合したままでは並べ替えられない
  if(tangled.length) toast('並べ替えのため、結合'+tangled.length+'か所をほどいて値を入れました（⌘Zで戻せます）');
  const buf={};
  for(let i=0;i<idx.length;i++){
    const srcR=idx[i], dstR=start+i;
    for(let c=s.c1;c<=s.c2;c++){
      const cell=sheet().cells[addrOf(srcR,c)];
      if(cell){ const nc={...cell};
        if(nc.v&&nc.v[0]==='=') nc.v='='+shiftRelative(nc.v.slice(1),dstR-srcR,0);
        buf[addrOf(dstR,c)]=nc;
      } else buf[addrOf(dstR,c)]=null;
    }
  }
  for(const a in buf){ if(buf[a]) sheet().cells[a]=buf[a]; else delete sheet().cells[a]; }
  commit();
  if(sheet().filter) applyFilterView();
  return true;
}

// ==== フィルタ（見出し行ごとの絞り込み。行を隠すだけで値は触らない） ====
// sheet().filter = {r:見出し行, r2:最終行, c1,c2:列範囲, sel:{"列":[表示する値...]}}
let fltCol=null, fltHidden=0;
function filterOf(){ return sheet().filter||null; }
function isFilterHeader(r,c){ const f=filterOf(); return !!f&&r===f.r&&c>=f.c1&&c<=f.c2; }
function colSel(c){ const f=filterOf(); return (f&&f.sel&&f.sel[String(c)])||null; }
function filterActive(c){ return !!colSel(c); }
function keyOf(r,c){ return displayOf(addrOf(r,c)); }
function rowVisible(r){
  const f=filterOf(); if(!f||!f.sel) return true;
  if(r<=f.r||r>f.r2) return true;
  for(const k in f.sel){
    const allow=f.sel[k];
    if(allow&&allow.indexOf(keyOf(r,+k))<0) return false;
  }
  return true;
}
function nextVisibleRow(r,step,fallback){
  let n=r;
  while(n>=0&&n<sheet().rows&&!rowVisible(n)) n+=step;
  return (n<0||n>=sheet().rows)? fallback : n;
}
function applyFilterView(){
  const tb=tbody(); if(!tb) return;
  let hidden=0;
  for(let r=0;r<sheet().rows;r++){
    const tr=tb.rows[r]; if(!tr) continue;
    const vis=rowVisible(r);
    tr.style.display=vis? '' : 'none';
    if(!vis) hidden++;
  }
  fltHidden=hidden;
  markFilterCols(); updateStatus(); paintSel();
}
function markFilterCols(){
  const f=filterOf();
  if(!f&&!document.querySelector('#grid-t th.ch.fcol')) return;
  document.querySelectorAll('#grid-t th.ch').forEach(th=>{
    const c=+th.dataset.c;
    th.classList.toggle('fcol', !!f&&c>=f.c1&&c<=f.c2&&filterActive(c));
  });
}
function paintFilterHead(td,c,shown){
  td.textContent='';
  const cap=document.createElement('span'); cap.className='fh-cap'; cap.textContent=shown;
  const on=filterActive(c);
  const b=document.createElement('button');
  b.type='button'; b.className='fh-btn'+(on?' on':''); b.dataset.fc=String(c);
  b.textContent=on? '▼' : '▽';
  b.title=on? '絞り込み中（クリックで変更）' : '絞り込み・並べ替え';
  td.appendChild(cap); td.appendChild(b);
}
// ==== フィルタの付け外し ====
function filterTargetRange(){
  const s=selRange();
  if(s.r1===s.r2&&s.c1===s.c2) return currentRegion(cur.r,cur.c);
  return s;
}
function setFilterRange(range){
  const s=range||filterTargetRange();
  if(s.r2<=s.r1){ alert('見出し行とデータ行を含む範囲を選んでください'); return false; }
  sheet().filter={r:s.r1,r2:s.r2,c1:s.c1,c2:s.c2,sel:{}};
  afterFilterChange(true);
  return true;
}
function clearFilter(){
  hideFilterPanel();
  if(!filterOf()) return false;
  delete sheet().filter;
  afterFilterChange(true);
  return true;
}
function toggleFilter(){ return filterOf()? clearFilter() : setFilterRange(); }
function refreshFilterHeads(){ // 見出しの▽だけ描き直す（全セル再描画は重い）
  const f=filterOf(); if(!f) return;
  for(let c=f.c1;c<=f.c2;c++){
    const td=$('c-'+f.r+'-'+c);
    if(td) paintFilterHead(td,c,displayOf(addrOf(f.r,c)));
  }
}
function afterFilterChange(structural){
  if(usesSubtotal()){ recalc(); structural=true; }
  if(structural) refreshCells(); else refreshFilterHeads();
  applyFilterView();   // 行の表示・非表示
  if(REVIEW) autosave(); else markDirty();
}
// ==== フィルタのパネル ====
function cmpFilterVals(a,b){
  if(a===''&&b!=='') return 1;
  if(b===''&&a!=='') return -1;
  const na=Number(String(a).replace(/[,¥%\s]/g,'')), nb=Number(String(b).replace(/[,¥%\s]/g,''));
  if(a!==''&&b!==''&&!isNaN(na)&&!isNaN(nb)) return na-nb;
  return String(a).localeCompare(String(b),'ja');
}
function colValues(c){
  const f=filterOf(); if(!f) return [];
  const m=new Map();
  for(let r=f.r+1;r<=f.r2;r++){ const k=keyOf(r,c); m.set(k,(m.get(k)||0)+1); }
  return [...m.entries()].map(([v,n])=>({v,n})).sort((x,y)=>cmpFilterVals(x.v,y.v));
}
function hideFilterPanel(){ const p=$('fltp'); if(p){ p.hidden=true; } fltCol=null; }
function openFilterPanel(c,anchor){
  const f=filterOf(); if(!f) return;
  fltCol=c;
  const p=$('fltp');
  $('fp-ttl').textContent=(keyOf(f.r,c)||colName(c)+'列')+'（'+colName(c)+'列）';
  $('fp-q').value='';
  $('fp-asc').disabled=READONLY; $('fp-desc').disabled=READONLY;
  renderFilterList();
  p.hidden=false;
  const rc=anchor.getBoundingClientRect(), ph=p.offsetHeight;
  p.style.left=Math.max(6,Math.min(rc.right-268,innerWidth-274))+'px';
  p.style.top=(rc.bottom+4+ph>innerHeight? Math.max(6,rc.top-4-ph) : rc.bottom+4)+'px';
  $('fp-q').focus();
}
function mkFilterRow(label,count,checked,onToggle){
  const row=document.createElement('label'); row.className='fp-row';
  const cb=document.createElement('input'); cb.type='checkbox'; cb.checked=checked;
  const v=document.createElement('span'); v.className='fp-v'; v.textContent=label;
  row.appendChild(cb); row.appendChild(v);
  if(count!=null){ const n=document.createElement('span'); n.className='fp-n'; n.textContent=count; row.appendChild(n); }
  cb.addEventListener('change',()=>onToggle(cb.checked));
  return row;
}
function renderFilterList(){
  const list=$('fp-list'); if(fltCol==null) return;
  const q=$('fp-q').value.trim().toLowerCase();
  const all=colValues(fltCol);
  const shown=q? all.filter(o=>String(o.v).toLowerCase().indexOf(q)>=0) : all;
  const isOn=v=>{ const s=colSel(fltCol); return !s||s.indexOf(v)>=0; };
  list.textContent='';
  let allCb=null;
  const syncAll=()=>{ if(allCb) allCb.checked=shown.length>0&&shown.every(o=>isOn(o.v)); };
  const allRow=mkFilterRow(q?'（表示中をすべて）':'（すべて）',null,false,on=>{
    const keys=shown.map(o=>o.v);
    let next=colSel(fltCol)? colSel(fltCol).slice() : all.map(o=>o.v);
    if(on){ for(const k of keys) if(next.indexOf(k)<0) next.push(k); }
    else next=next.filter(k=>keys.indexOf(k)<0);
    setColSel(next,all);
    renderFilterList();   // 全行のチェックが変わるので作り直す
  });
  allCb=allRow.querySelector('input');
  list.appendChild(allRow);
  for(const o of shown.slice(0,400)){
    // 値の行は作り直さない（チェックのたびにDOMが入れ替わると連続で選べない）
    list.appendChild(mkFilterRow(o.v===''?'（空白）':o.v,o.n,isOn(o.v),on=>{
      let next=colSel(fltCol)? colSel(fltCol).slice() : all.map(x=>x.v);
      const i=next.indexOf(o.v);
      if(on){ if(i<0) next.push(o.v); } else if(i>=0) next.splice(i,1);
      setColSel(next,all); syncAll();
    }));
  }
  if(shown.length>400){
    const note=document.createElement('div'); note.className='fp-note';
    note.textContent='他 '+(shown.length-400)+' 件（検索でしぼってください）';
    list.appendChild(note);
  }
  if(!shown.length){
    const note=document.createElement('div'); note.className='fp-note'; note.textContent='該当なし';
    list.appendChild(note);
  }
  syncAll();
}
function setColSel(next,all){
  const f=filterOf(); if(!f) return;
  if(next.length>=all.length) delete f.sel[String(fltCol)];
  else f.sel[String(fltCol)]=next;
  afterFilterChange();
}
function clearColFilter(){
  const f=filterOf(); if(!f||fltCol==null) return;
  delete f.sel[String(fltCol)];
  afterFilterChange(); renderFilterList();
}
function sortByFilterCol(asc){
  const f=filterOf(); if(!f||fltCol==null||READONLY) return false;
  const c=fltCol;
  selA={r:f.r,c:f.c1}; cur={r:f.r2,c:f.c2};
  const ok=sortRange(c,asc,{r1:f.r,c1:f.c1,r2:f.r2,c2:f.c2},true);
  refreshCells(); applyFilterView(); hideFilterPanel();
  return ok;
}
function setName(n){ doc.name=n; $('hsub').textContent=n; document.title='CalcKit — '+n; }
function tdPos(td){ const m=/^c-(\d+)-(\d+)$/.exec(td.id); return m? {r:+m[1],c:+m[2]} : null; }
let dragSel=false, gripDrag=null, fillDrag=null, rowGripDrag=null;
function fillTarget(e){ // ドラッグ先→方向と数
  const td=document.elementFromPoint(e.clientX,e.clientY)?.closest?.('td');
  if(!td||!td.id.startsWith('c-')) return null;
  const p=tdPos(td), b=fillDrag.base;
  const dDown=p.r-b.r2, dUp=b.r1-p.r, dRight=p.c-b.c2, dLeft=b.c1-p.c;
  const best=Math.max(dDown,dUp,dRight,dLeft);
  if(best<=0) return {dir:'down',count:0};
  if(best===dDown) return {dir:'down',count:dDown};
  if(best===dUp) return {dir:'up',count:dUp};
  if(best===dRight) return {dir:'right',count:dRight};
  return {dir:'left',count:dLeft};
}
function fillGhost(t){
  const b=fillDrag.base, g=$('fill-box');
  if(!t||t.count<=0){ g.style.display='none'; return; }
  const s={r1:b.r1,c1:b.c1,r2:b.r2,c2:b.c2};
  if(t.dir==='down')s.r2=Math.min(sheet().rows-1,b.r2+t.count);
  if(t.dir==='up')s.r1=Math.max(0,b.r1-t.count);
  if(t.dir==='right')s.c2=Math.min(sheet().cols-1,b.c2+t.count);
  if(t.dir==='left')s.c1=Math.max(0,b.c1-t.count);
  positionBox(g,s);
}
function wireFilter(){ // 閲覧・編集の両モードで使う（絞り込みは見る操作）
  document.addEventListener('mousedown',e=>{
    if(e.target.closest('.fh-btn')){ e.stopPropagation(); return; } // セル選択を走らせない
    if(!e.target.closest('#fltp')) hideFilterPanel();
  },true);
  document.addEventListener('click',e=>{
    const b=e.target.closest('.fh-btn'); if(!b) return;
    e.preventDefault(); e.stopPropagation();
    const c=+b.dataset.fc;
    if(!$('fltp').hidden&&fltCol===c) hideFilterPanel(); else openFilterPanel(c,b);
  },true);
  $('fp-q').addEventListener('input',renderFilterList);
  $('fp-q').addEventListener('keydown',e=>{ if(e.key==='Escape'){ hideFilterPanel(); } e.stopPropagation(); });
  $('fp-asc').onclick=()=>sortByFilterCol(true);
  $('fp-desc').onclick=()=>sortByFilterCol(false);
  $('fp-clear').onclick=clearColFilter;
  $('fp-off').onclick=clearFilter;
  $('grid-wrap').addEventListener('scroll',()=>{ if(!$('fltp').hidden) hideFilterPanel(); });
  window.addEventListener('resize',()=>hideFilterPanel());
}
// 2026-09-25 セルを押したら表にフォーカスを移す。mousedownで既定動作を止めているので、
//   iframeに埋め込むと（viewer.html）枠の中にフォーカスが移らず、⌘C・矢印キーが外のページに行っていた
function focusGrid(){ const w=$('grid-wrap'); if(w&&document.activeElement!==w) w.focus({preventScroll:true}); }
function wireReadonlyEvents(){
  const wrap=$('grid-wrap');
  wrap.addEventListener('mousedown',e=>{
    const td=e.target.closest('td');
    if(td){ const p=tdPos(td); if(!p)return;
      if(e.shiftKey){ if(!selA)selA={...cur}; cur=p; } else { selA=null; cur=p; }
      paintSel(); e.preventDefault(); focusGrid(); return; }
    const rh=e.target.closest('th.rh');
    if(rh){ const r=+rh.dataset.r; selA={r,c:0}; cur={r,c:sheet().cols-1}; paintSel(); return; }
    const ch=e.target.closest('th.ch');
    if(ch){ const c=+ch.dataset.c; selA={r:0,c}; cur={r:sheet().rows-1,c}; paintSel(); }
  });
  document.addEventListener('keydown',e=>{
    if(e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA'||e.target.tagName==='SELECT')return;
    const mv={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]}[e.key];
    if(mv){ e.preventDefault(); moveCur(mv[0],mv[1],e.shiftKey); return; }
    if(e.key==='Tab'){ e.preventDefault(); moveCur(0,e.shiftKey?-1:1); return; }
    if(e.key==='Escape'){ selA=null; paintSel(); }
  });
  document.addEventListener('copy',e=>{ if(document.activeElement.tagName==='INPUT')return; copySel(e); });
  window.addEventListener('resize',paintSel);
}
function wireEvents(){
  const wrap=$('grid-wrap');
  // フィルハンドル
  $('fill-handle').addEventListener('mousedown',e=>{
    e.preventDefault(); e.stopPropagation();
    if(editing) endEdit(true);
    fillDrag={base:selRange()};
  });
  wrap.addEventListener('mousedown',e=>{
    hideCtx();
    const grip=e.target.closest('.colgrip');
    if(grip){ gripDrag={c:+grip.dataset.c,x:e.clientX,w:colWidth(+grip.dataset.c)}; e.preventDefault(); return; }
    const rgrip=e.target.closest('.rowgrip');
    if(rgrip){ const r=+rgrip.dataset.r;
      rowGripDrag={r,y:e.clientY,h:(sheet().rowH&&sheet().rowH[r])||30};
      e.preventDefault(); e.stopPropagation(); return; }
    const td=e.target.closest('td');
    if(td){ const p=tdPos(td); if(!p)return;
      if(pointAt(p,false)){ pointDrag=true; e.preventDefault(); return; }   // 式の途中ならセル番地を入れる
      if(editing) endEdit(true);
      if(e.shiftKey){ if(!selA)selA={...cur}; cur=p; } else { selA=null; cur=p; }
      dragSel=true; paintSel(); e.preventDefault(); focusGrid(); return; }
    const rh=e.target.closest('th.rh');
    if(rh){ if(editing)endEdit(true); const r=+rh.dataset.r;
      selA={r,c:0}; cur={r,c:sheet().cols-1}; paintSel(); return; }
    const ch=e.target.closest('th.ch');
    if(ch){ if(editing)endEdit(true); const c=+ch.dataset.c;
      selA={r:0,c}; cur={r:sheet().rows-1,c}; paintSel(); return; }
  });
  window.addEventListener('mousemove',e=>{
    if(fillDrag){ fillGhost(fillTarget(e)); return; }
    if(rowGripDrag){ const h=Math.max(24,rowGripDrag.h+e.clientY-rowGripDrag.y);
      (sheet().rowH||(sheet().rowH={}))[rowGripDrag.r]=h;
      const tr=$('c-'+rowGripDrag.r+'-0'); if(tr) tr.parentElement.style.height=h+'px';
      return; }
    if(gripDrag){ const w=Math.max(40,gripDrag.w+e.clientX-gripDrag.x);
      sheet().colW[gripDrag.c]=w;
      document.querySelectorAll(`#grid-t th.ch[data-c="${gripDrag.c}"]`)
        .forEach(th=>{ th.style.width=w+'px'; th.style.minWidth=w+'px'; });
      applyNumClip(gripDrag.c);   // C2: 幅が変わったその列の数だけ ### を付け外し（2026-11-15）
      return; }
    if(pointDrag){ const t=document.elementFromPoint(e.clientX,e.clientY)?.closest?.('td'), q=t&&tdPos(t); if(q) pointAt(q,true); return; }
    if(!dragSel) return;
    const td=document.elementFromPoint(e.clientX,e.clientY)?.closest?.('td');
    if(td&&td.id.startsWith('c-')){ const p=tdPos(td);
      if(p&&(p.r!==cur.r||p.c!==cur.c)){ if(!selA)selA={...cur}; cur=p; paintSel(); } }
  });
  window.addEventListener('mouseup',e=>{
    pointDrag=false;
    if(fillDrag){ const t=fillTarget(e); $('fill-box').style.display='none';
      if(t&&t.count>0) performFill(fillDrag.base,t.dir,t.count,e.altKey);
      fillDrag=null; return; }
    if(rowGripDrag){ rowGripDrag=null; markDirty(); paintSel(); }
    if(gripDrag){ gripDrag=null; applyFreeze(); markDirty(); } dragSel=false; });
  wrap.addEventListener('dblclick',e=>{ const td=e.target.closest('td');
    if(td&&tdPos(td)){ startEdit(); } });
  wrap.addEventListener('contextmenu',e=>{
    const rh=e.target.closest('th.rh'), ch=e.target.closest('th.ch');
    if(!rh&&!ch) return;
    e.preventDefault();
    if(rh){ const r=+rh.dataset.r;
      showCtx(e.clientX,e.clientY,[
        {label:'上に行を挿入',fn:()=>insertRow(r)},
        {label:'下に行を挿入',fn:()=>insertRow(r+1)},'-',
        {label:`行${r+1}を削除`,fn:()=>deleteRow(r)}]); }
    else { const c=+ch.dataset.c;
      showCtx(e.clientX,e.clientY,[
        {label:'左に列を挿入',fn:()=>insertCol(c)},
        {label:'右に列を挿入',fn:()=>insertCol(c+1)},'-',
        {label:`${colName(c)}列で昇順に並べ替え`,fn:()=>sortRange(c,true)},
        {label:`${colName(c)}列で降順に並べ替え`,fn:()=>sortRange(c,false)},'-',
        {label:filterOf()?'フィルタを外す':'フィルタを付ける（見出し行に▽）',fn:toggleFilter},'-',
        {label:`${colName(c)}列を削除`,fn:()=>deleteCol(c)}]); }
  });
  document.addEventListener('mousedown',e=>{ if(!e.target.closest('#ctx')) hideCtx(); });

  // キーボード
  document.addEventListener('keydown',e=>{
    const inInput=e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA'||e.target.tagName==='SELECT';
    if(editing||inInput) return;
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){ e.preventDefault(); e.shiftKey?redo():undo(); return; }
    if(e.metaKey||e.ctrlKey) return; // ⌘C/V/Xはcopy/pasteイベント側
    const mv={ArrowUp:[-1,0],ArrowDown:[1,0],ArrowLeft:[0,-1],ArrowRight:[0,1]}[e.key];
    if(mv){ e.preventDefault(); moveCur(mv[0],mv[1],e.shiftKey); return; }
    if(e.key==='Enter'){ e.preventDefault(); startEdit(); return; }
    if(e.key==='F2'){ e.preventDefault(); startEdit(); return; }
    if(e.key==='Tab'){ e.preventDefault(); moveCur(0,e.shiftKey?-1:1); return; }
    if(e.key==='Delete'||e.key==='Backspace'){ e.preventDefault();
      pushUndo(); const s=selRange();
      for(let r=s.r1;r<=s.r2;r++) for(let c=s.c1;c<=s.c2;c++) setRaw(addrOf(r,c),'');
      commit(); return; }
    if(e.key==='Escape'){ selA=null; paintSel(); return; }
    if(e.isComposing||e.keyCode===229){ startEdit(''); return; }   // 日本語入力: 1文字目も変換に渡す
    if(e.key.length===1&&!e.altKey){ e.preventDefault(); startEdit(e.key); showFnHelp(ed()); }   // 止めないと1文字目が二重に入る
  });
  for(const b of [ed(),$('fx')]) wireFormulaBox(b);
  // セル編集
  ed().addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!(e.isComposing||e.keyCode===229)){ e.preventDefault(); endEdit(true,'down'); }
    else if(e.key==='Tab'){ e.preventDefault(); endEdit(true,'right'); }
    else if(e.key==='Escape'){ e.preventDefault(); endEdit(false); }
    e.stopPropagation();
  });
  ed().addEventListener('blur',()=>{ if(editing) endEdit(true); });
  ed().addEventListener('input',()=>{ $('fx').value=ed().value; });
  // 数式バー
  $('fx').addEventListener('keydown',e=>{
    if(e.key==='Enter'&&!(e.isComposing||e.keyCode===229)){ e.preventDefault(); setCellAndRecalc(addrOf(cur.r,cur.c),$('fx').value); moveCur(1,0); $('fx').blur(); }
    else if(e.key==='Escape'){ e.preventDefault(); updateFxBar(); $('fx').blur(); }
  });
  // クリップボード
  document.addEventListener('copy',e=>{ if(editing||document.activeElement.tagName==='INPUT')return; copySel(e); });
  document.addEventListener('cut',e=>{ if(editing||document.activeElement.tagName==='INPUT')return; copySel(e,true); });
  document.addEventListener('paste',e=>{
    if(editing||document.activeElement.tagName==='INPUT')return;
    const t=e.clipboardData&&e.clipboardData.getData('text/plain');
    if(t){ e.preventDefault(); pasteAt(t); }
  });

  // プルダウン▾: クリックで選択肢メニュー
  $('dd-btn').addEventListener('mousedown',e=>{ e.preventDefault(); e.stopPropagation(); });
  $('dd-btn').addEventListener('click',e=>{
    e.stopPropagation();
    const cl=sheet().cells[addrOf(cur.r,cur.c)];
    if(!cl||!cl.opts) return;
    const rc=$('dd-btn').getBoundingClientRect();
    showCtx(rc.left,rc.bottom+2,cl.opts.map(o=>({label:escHtml(o),fn:()=>setCellAndRecalc(addrOf(cur.r,cur.c),o)})));
  });
  // 書式ボタン
  $('fbold').onclick=toggleBold;
  $('fnum').onclick=()=>applyFmt('num');
  $('fyen').onclick=()=>applyFmt('yen');
  $('fpct').onclick=()=>applyFmt('pct');
  $('fdec').onclick=()=>applyFmt('dec2');
  $('fdate').onclick=()=>applyFmt('date');
  $('fclr').onclick=()=>applyFmt(null);
  $('fal').onclick=()=>applyAlign('align','l');
  $('fac').onclick=()=>applyAlign('align','c');
  $('far').onclick=()=>applyAlign('align','r');
  $('fvt').onclick=()=>applyAlign('valign','t');
  $('fvm').onclick=()=>applyAlign('valign','m');
  $('fvb').onclick=()=>applyAlign('valign','b');
  $('fwrap').onclick=toggleWrap;
  $('fdd').onclick=showOptsModal;
  $('fflt').onclick=toggleFilter;
  $('fcond').onclick=showCondModal;
  $('fpivot').onclick=showPivotModal;
  $('fgoal').onclick=()=>showGoalModal();
  $('ffrz').onclick=toggleFreeze;
  $('fmerge').onclick=toggleMerge;
  wireTry(); wireCheck();
  $('fkakei').onclick=showKakeiModal;
  $('fchart').onclick=showChartModal;
  $('frowa').onclick=()=>{ pushUndo(); sheet().rows+=10; buildGrid(); markDirty(); };
  $('fcola').onclick=()=>{ pushUndo(); sheet().cols+=4; buildGrid(); markDirty(); };
  // ヘッダー
  $('btmpl').onchange=e=>{ const v=e.target.value; e.target.value='';
    if(v&&confirm('現在のシートを置き換えます。よろしいですか？（⌘Zで戻せます）')){
      clearSaveTarget(); loadTemplate(v);
    } };
  $('bopen').onclick=openDocument;
  $('bcsv').onclick=()=>download(doc.name+'.csv','\ufeff'+buildCSV(),'text/csv');
  // ファイルのドロップで開く（.xlsx / .json / .csv / .tsv / .txt）
  const gwrap=$('grid-wrap');
  if(gwrap){
    ['dragover','dragenter'].forEach(evn=>gwrap.addEventListener(evn,e=>{
      if(READONLY||!e.dataTransfer||!Array.from(e.dataTransfer.types||[]).includes('Files'))return;
      e.preventDefault(); e.dataTransfer.dropEffect='copy'; }));
    gwrap.addEventListener('drop',e=>{
      if(READONLY)return;
      const f=e.dataTransfer&&e.dataTransfer.files&&e.dataTransfer.files[0]; if(!f)return;
      e.preventDefault();
      if(/\.(xlsx|xlsm|xlsb)$/i.test(f.name)){
        const rd=new FileReader(); rd.onload=()=>importXlsxArrayBuffer(f.name,rd.result); rd.readAsArrayBuffer(f);
      }else if(/\.(json|csv|tsv|txt)$/i.test(f.name)){
        const rd=new FileReader(); rd.onload=()=>loadOpenedText(f.name,decodeText(rd.result),null); rd.readAsArrayBuffer(f);
      }
    });
  }
  const excelDialog=$('excelExport');
  $('bxls').onclick=()=>{ $('excelSplitRow').hidden=!doc.sheets.some(s=>s.merges&&s.merges.length); excelDialog.showModal(); };
  excelDialog.addEventListener('keydown',e=>e.stopPropagation());
  for(const [id,save] of [['excelFormulas',()=>exportXlsx($('excelSplit').checked&&!$('excelSplitRow').hidden)],['excelValues',exportXls]]){
    $(id).onclick=()=>{
      try{save();excelDialog.close();}
      catch(error){alert('Excelに書き出せませんでした。'+error.message);}
    };
  }
  // 相手のキットが無い公開版では、押しても動かないボタンを出さない（kits-public.js は公開版にだけある）
  $('bslide').onclick=()=>download(doc.name+'-slide.html',buildSlideHtml(),'text/html');
  $('bsave').onclick=e=>saveDocument(e.shiftKey);
  $('breset').onclick=()=>{ if(!confirm('保存内容を消してデモシートに戻します。よろしいですか？'))return;
    localStorage.removeItem(STORAGE_KEY); clearSaveTarget(); loadTemplate('pl'); };
  // シート名
  $('hsub').onclick=()=>{
    const cu=$('hsub'); if(cu.querySelector('input'))return;
    const inp=document.createElement('input'); inp.value=doc.name;
    cu.textContent=''; cu.appendChild(inp); inp.focus(); inp.select();
    const done=ok=>{ const v=ok? inp.value.trim():doc.name; setName(v||doc.name); markDirty(); };
    inp.onkeydown=e=>{ if(e.key==='Enter'&&!(e.isComposing||e.keyCode===229))done(true); if(e.key==='Escape')done(false); e.stopPropagation(); };
    inp.onblur=()=>done(true);
  };
  window.addEventListener('resize',()=>{ if(editing)endEdit(true); });
}

function applyReadonlyUi(){
  if(!READONLY)return;
  document.body.classList.add('ck-readonly');
  document.querySelectorAll('header .hbtn').forEach(el=>{ el.hidden=true;el.style.display='none'; });
  const fxbar=document.querySelector('.fxbar'); if(fxbar){fxbar.hidden=true;fxbar.style.display='none';}
  const grid=$('grid-wrap'); if(grid){grid.style.top='48px';grid.style.bottom='50px';}
  const fx=$('fx'); if(fx){fx.readOnly=true;fx.tabIndex=-1;}
  const ed0=ed(); if(ed0)ed0.disabled=true;
  const fill=$('fill-handle'); if(fill)fill.hidden=true;
  const dd=$('dd-btn'); if(dd)dd.hidden=true;
  const hs=$('hsub'); if(hs){hs.title='読み取り専用';hs.style.cursor='default';}
  const hint=document.querySelector('.status .hint');
  document.querySelectorAll('.status>span').forEach(el=>{el.style.display='none';});
  const fe=$('st-flt'); if(fe)fe.style.display='inline';   // 絞り込み中の件数だけは残す
  if(hint)hint.textContent='読み取り専用　タブで最新表を切り替え／見出しの▽で絞り込み／セルを選択してコピー可能';
  if(EMBED)document.body.classList.add('ck-embed');
}
function applyReviewUi(){
  if(!REVIEW)return;
  document.body.classList.add('ck-review');
  document.querySelectorAll('header .hbtn').forEach(el=>{el.style.display='none';});
  ['bsave','bxls'].forEach(id=>{const el=$(id);if(el){el.hidden=false;el.style.display='inline-block';}});
  if($('bsave'))$('bsave').textContent='保存 (.calc)';
  const fxbar=document.querySelector('.fxbar');if(fxbar)fxbar.style.display='none';
  const grid=$('grid-wrap');if(grid){grid.style.top='48px';grid.style.bottom='42px';}
  const fill=$('fill-handle');if(fill){fill.hidden=true;fill.style.display='none';}
  const dd=$('dd-btn');if(dd){dd.hidden=false;dd.style.display='none';}
  document.querySelectorAll('.status>span').forEach(el=>{el.style.display='none';});
  const fe=$('st-flt'); if(fe)fe.style.display='inline';   // 絞り込み中の件数だけは残す
  if(EMBED)document.body.classList.add('ck-embed');
}
function initExternalBridge(){
  if(!EMBED)return;
  window.addEventListener('message',e=>{
    if(e.source!==parent||!e.data||e.data.type!=='calckit:load')return;
    try{
      loadDocument(e.data.doc);
      parent.postMessage({type:'calckit:loaded',name:doc.name,sheets:doc.sheets.map(s=>s.name)},'*');
    }catch(err){
      parent.postMessage({type:'calckit:error',message:String(err&&err.message||err)},'*');
    }
  });
  parent.postMessage({type:'calckit:ready',hasDocument:REVIEW&&restoredDocument},'*');
}

// ==== 条件付き書式の小窓（規則の管理）====
function parseRangeStr(s){
  if(!s) return null;
  const m=/^\s*([A-Za-z]+[0-9]+)\s*(?::\s*([A-Za-z]+[0-9]+))?\s*$/.exec(s);
  if(!m) return null;
  const a=parseAddr(m[1].toUpperCase()); if(!a) return null;
  const b=m[2]? parseAddr(m[2].toUpperCase()) : a; if(!b) return null;
  return normRange({r1:a.r,c1:a.c,r2:b.r,c2:b.c});
}
function rangeToStr(rg){ return addrOf(rg.r1,rg.c1)+(rg.r1===rg.r2&&rg.c1===rg.c2?'':':'+addrOf(rg.r2,rg.c2)); }
function showCondModal(){
  if(READONLY||REVIEW)return false;
  const rules=sheet().condfmt||[];
  const selStr=rangeToStr(selRange());
  const opL={'>=':'以上','<=':'以下','between':'範囲','contains':'文字を含む','empty':'空'};
  const sw=c=>c?`<span style="display:inline-block;width:12px;height:12px;border:1px solid #cbd5e1;background:${escHtml(c)};vertical-align:middle;margin:0 2px"></span>`:'';
  const listHtml=rules.length? rules.map((r,i)=>{
    let desc,style;
    if(r.kind==='databar'){ desc='データバー'; style=sw(r.barColor); }
    else{ const val=r.op==='contains'?('「'+(r.text||'')+'」'):r.op==='between'?((r.v1)+'〜'+(r.v2)):r.op==='empty'?'':(r.v1);
      desc=(opL[r.op]||r.op)+(val!==''&&val!=null?' '+val:'');
      style=sw(r.bg)+(r.color?`<span style="color:${escHtml(r.color)};font-weight:700">A</span>`:'')+(r.bold?'<b>太</b>':''); }
    return `<div style="display:flex;align-items:center;gap:8px;padding:5px 2px;border-bottom:1px solid var(--border)">
      <span style="flex:1;font-size:13px">${escHtml(rangeToStr(r.range))}：${escHtml(desc)} ${style}</span>
      <button class="fbtn" data-del="${i}">削除</button></div>`;
  }).join('') : '<div class="note">まだ規則はありません</div>';
  openModal(`<h3>条件付き書式</h3>
    <div style="max-height:150px;overflow:auto;margin-bottom:10px">${listHtml}</div>
    <div style="border-top:2px solid var(--border);padding-top:8px">
    <label>範囲</label><input id="cf-range" value="${escHtml(selStr)}">
    <label>種類</label><select id="cf-kind">
      <option value="cell">セルの値で色を付ける</option>
      <option value="databar">データバー（セル内の横棒）</option></select>
    <div id="cf-cell">
      <label>条件</label><select id="cf-op">
        <option value=">=">値が ○ 以上</option><option value="<=">値が ○ 以下</option>
        <option value="between">範囲 ○〜○</option><option value="contains">文字を含む</option>
        <option value="empty">空セル</option></select>
      <div style="display:flex;gap:8px;margin-top:4px">
        <input id="cf-v1" placeholder="値" style="flex:1">
        <input id="cf-v2" placeholder="上限" style="flex:1;display:none">
        <input id="cf-text" placeholder="文字" style="flex:1;display:none"></div>
      <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:10px">
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input type="checkbox" id="cf-bgon" checked>塗り <input type="color" id="cf-bg" value="#fde68a" style="width:40px;padding:0"></label>
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input type="checkbox" id="cf-fgon">文字色 <input type="color" id="cf-fg" value="#b91c1c" style="width:40px;padding:0"></label>
        <label style="margin:0;display:inline-flex;align-items:center;gap:4px"><input type="checkbox" id="cf-bold">太字</label>
      </div>
    </div>
    <div id="cf-bar" style="display:none">
      <label>バーの色</label><input type="color" id="cf-barcolor" value="#9cc3ea" style="width:40px;padding:0"></div>
    </div>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button>
    <button class="m-save" id="m-go">規則を追加</button></div>`);
  const kind=$('cf-kind'),op=$('cf-op');
  const syncKind=()=>{ const b=kind.value==='databar';
    $('cf-bar').style.display=b?'block':'none'; $('cf-cell').style.display=b?'none':'block'; };
  const syncOp=()=>{ const o=op.value;
    $('cf-v1').style.display=(o==='contains'||o==='empty')?'none':'block';
    $('cf-v2').style.display=o==='between'?'block':'none';
    $('cf-text').style.display=o==='contains'?'block':'none'; };
  kind.onchange=syncKind; op.onchange=syncOp; syncKind(); syncOp();
  document.querySelectorAll('#modal [data-del]').forEach(b=>b.onclick=()=>{ removeCondRule(+b.dataset.del); showCondModal(); });
  $('m-go').onclick=()=>{
    const rg=parseRangeStr($('cf-range').value); if(!rg){ alert('範囲の形が正しくありません（例 A1:B5）'); return; }
    if(kind.value==='databar'){ addCondRule({kind:'databar',range:rg,barColor:$('cf-barcolor').value}); }
    else{
      const r={kind:'cell',range:rg,op:op.value};
      if(op.value==='between'){ r.v1=$('cf-v1').value; r.v2=$('cf-v2').value; }
      else if(op.value==='contains'){ r.text=$('cf-text').value; }
      else if(op.value!=='empty'){ r.v1=$('cf-v1').value; }
      if($('cf-bgon').checked) r.bg=$('cf-bg').value;
      if($('cf-fgon').checked) r.color=$('cf-fg').value;
      if($('cf-bold').checked) r.bold=1;
      if(!r.bg&&!r.color&&!r.bold){ alert('塗り・文字色・太字のどれかを選んでください'); return; }
      addCondRule(r);
    }
    showCondModal();   // 一覧を更新して開いたまま
  };
}

// ==== 簡易ピボット（選んだ範囲→新しいシートに集計表）====
function pivotNum(x){ return (typeof x==='number'&&!Number.isInteger(x))? +x.toFixed(4) : x; }
function pivotAgg(agg,list){
  if(agg==='count'){ let n=0; for(const x of list) if(x!=null&&x!=='') n++; return n; }
  let sum=0,cnt=0; for(const x of list){ const n=(typeof x==='number')?x:parseFloat(x); if(isFinite(n)){ sum+=n; cnt++; } }
  if(agg==='avg') return cnt? sum/cnt : 0;
  return sum;
}
function computePivot(meta){
  const si=sheetIdx(meta.srcSheetName); if(si<0) return null;
  const rowAbs=meta.c1+meta.rowField;
  const colAbs=meta.colField>=0? meta.c1+meta.colField : -1;
  const valAbs=meta.c1+meta.valField;
  const dsp=(r,c)=> displayOfIn(si,addrOf(r,c));
  const rawV=(r,c)=> vals[si+'!'+addrOf(r,c)];
  const rowKeys=[],colKeys=[],seenR={},seenC={},recs=[];
  for(let r=meta.r1+1;r<=meta.r2;r++){
    const rk=dsp(r,rowAbs);
    const ck=colAbs>=0? dsp(r,colAbs) : '値';
    const vv=rawV(r,valAbs);
    if(rk===''&&(vv==null||vv==='')) continue;   // 完全に空の行は飛ばす
    if(!(rk in seenR)){ seenR[rk]=1; rowKeys.push(rk); }
    if(!(ck in seenC)){ seenC[ck]=1; colKeys.push(ck); }
    recs.push({rk,ck,v:vv});
  }
  const agg=(rk,ck)=> pivotAgg(meta.agg, recs.filter(x=>(rk==null||x.rk===rk)&&(ck==null||x.ck===ck)).map(x=>x.v));
  const grid={},rowTot={},colTot={};
  for(const rk of rowKeys){ grid[rk]={}; for(const ck of colKeys) grid[rk][ck]=agg(rk,ck); rowTot[rk]=agg(rk,null); }
  for(const ck of colKeys) colTot[ck]=agg(null,ck);
  return {rowName:dsp(meta.r1,rowAbs)||'行', hasCol:colAbs>=0, colName:colAbs>=0?(dsp(meta.r1,colAbs)||'列'):null,
    valHeader:dsp(meta.r1,valAbs)||'値', rowKeys,colKeys,grid,rowTot,colTot,grand:agg(null,null),agg:meta.agg};
}
function writePivot(sh,meta){
  sh.cells={};
  const P=computePivot(meta);
  sh.colW={0:160};
  if(!P){ sh.cells['A1']={v:'（元の範囲が見つかりません）'}; sh.rows=20; sh.cols=10; sh.pivot=meta; return; }
  const aggL={sum:'合計',count:'件数',avg:'平均'}[meta.agg]||'';
  sh.cells['A1']={v:P.rowName,bold:1,bg:'#EEF3F8'};
  let lastCol;
  if(P.hasCol){
    for(let j=0;j<P.colKeys.length;j++) sh.cells[addrOf(0,1+j)]={v:String(P.colKeys[j]),bold:1,bg:'#EEF3F8',align:'r'};
    const totCol=1+P.colKeys.length; lastCol=totCol;
    sh.cells[addrOf(0,totCol)]={v:'総計',bold:1,bg:'#EEF3F8',align:'r'};
    for(let i=0;i<P.rowKeys.length;i++){ const rk=P.rowKeys[i], r=1+i;
      sh.cells[addrOf(r,0)]={v:String(rk)};
      for(let j=0;j<P.colKeys.length;j++) sh.cells[addrOf(r,1+j)]={v:String(pivotNum(P.grid[rk][P.colKeys[j]]))};
      sh.cells[addrOf(r,totCol)]={v:String(pivotNum(P.rowTot[rk])),bold:1};
    }
    const tr=1+P.rowKeys.length;
    sh.cells[addrOf(tr,0)]={v:'総計',bold:1};
    for(let j=0;j<P.colKeys.length;j++) sh.cells[addrOf(tr,1+j)]={v:String(pivotNum(P.colTot[P.colKeys[j]])),bold:1};
    sh.cells[addrOf(tr,totCol)]={v:String(pivotNum(P.grand)),bold:1};
    sh.rows=Math.max(30,tr+8);
  }else{
    sh.cells['B1']={v:aggL+'：'+P.valHeader,bold:1,bg:'#EEF3F8',align:'r'}; lastCol=1;
    for(let i=0;i<P.rowKeys.length;i++){ const rk=P.rowKeys[i], r=1+i;
      sh.cells[addrOf(r,0)]={v:String(rk)};
      sh.cells[addrOf(r,1)]={v:String(pivotNum(P.rowTot[rk]))};
    }
    const tr=1+P.rowKeys.length;
    sh.cells[addrOf(tr,0)]={v:'総計',bold:1};
    sh.cells[addrOf(tr,1)]={v:String(pivotNum(P.grand)),bold:1};
    sh.rows=Math.max(30,tr+8);
  }
  sh.cols=Math.max(12,lastCol+4);
  sh.pivot=meta;
}
function createPivot(meta){
  if(READONLY)return 'READONLY';
  if(meta.rowField==null||meta.rowField<0) return '行の軸を選んでください';
  if(meta.valField==null||meta.valField<0) return '値の列を選んでください';
  pushUndo();
  const sh=newSheet(uniqueSheetName('ピボット'));
  writePivot(sh,meta);
  doc.sheets.push(sh); doc.active=doc.sheets.length-1; cur={r:0,c:0}; selA=null;
  recalc(); buildGrid(); markDirty();
  return null;
}
function refreshPivot(i){
  if(READONLY)return false;
  const sh=doc.sheets[i]; if(!sh||!sh.pivot) return false;
  pushUndo(); writePivot(sh,sh.pivot);
  if(i===doc.active){ recalc(); buildGrid(); } else recalc();
  markDirty(); return true;
}
function pivotFields(rg){ const h=[]; for(let c=rg.c1;c<=rg.c2;c++) h.push(displayOf(addrOf(rg.r1,c))||colName(c)); return h; }
function showPivotModal(){
  if(READONLY||REVIEW)return false;
  if(sheet().pivot){
    const m=sheet().pivot;
    openModal(`<h3>ピボット</h3>
      <div class="note">このシートは「${escHtml(m.srcSheetName)}」の ${escHtml(rangeToStr(m))} から作った集計表です。<br>
      もとの範囲を直したら「更新」で作り直せます。</div>
      <div class="modal-btns"><button class="m-cancel" id="m-cancel">閉じる</button>
      <button class="m-save" id="m-go">更新</button></div>`);
    $('m-go').onclick=()=>{ refreshPivot(doc.active); closeModal(); toast('ピボットを更新した'); };
    return;
  }
  const rg=normRange(selRange());
  if(rg.r1===rg.r2){ alert('ピボットのもとにする範囲（先頭行が見出し）を選んでください'); return; }
  const h=pivotFields(rg);
  const opt=(sel,none)=> (none?'<option value="-1">（なし）</option>':'')
    +h.map((x,i)=>`<option value="${i}"${i===sel?' selected':''}>${escHtml(x)}</option>`).join('');
  openModal(`<h3>ピボット集計表を作る</h3>
    <div class="note">選んだ範囲 ${escHtml(rangeToStr(rg))}（先頭行が見出し）から、行の軸・列の軸・値を選んで新しいシートに集計します。</div>
    <label>行の軸</label><select id="pv-row">${opt(0)}</select>
    <label>列の軸（任意）</label><select id="pv-col">${opt(-1,true)}</select>
    <label>値</label><select id="pv-val">${opt(h.length>1?1:0)}</select>
    <label>集計</label><select id="pv-agg">
      <option value="sum">合計</option><option value="count">件数</option><option value="avg">平均</option></select>
    <div class="modal-btns"><button class="m-cancel" id="m-cancel">キャンセル</button>
    <button class="m-save" id="m-go">作成</button></div>`);
  $('m-go').onclick=()=>{
    const meta={srcSheetName:sheet().name,r1:rg.r1,c1:rg.c1,r2:rg.r2,c2:rg.c2,
      rowField:+$('pv-row').value,colField:+$('pv-col').value,valField:+$('pv-val').value,agg:$('pv-agg').value};
    const err=createPivot(meta); if(err){ alert(err); return; }
    closeModal(); toast('ピボット集計表を作った');
  };
}

// ==== .xlsx の見た目（太字・文字色・横位置）を zip から補う ====
//   SheetJS無料版は塗り色と書式(z)は読めるが、太字・文字色・横位置は落とす。そこで xlsx(=zip)の
//   styles.xml とシートXMLを自前で読み、値のあるセルに足す。DecompressionStreamで file:// でも動く。
function rgbHex(rgb){ if(!rgb||typeof rgb!=='string')return null; let h=rgb.replace('#','').trim();
  if(h.length===8)h=h.slice(2); if(!/^[0-9a-fA-F]{6}$/.test(h))return null; return '#'+h.toUpperCase(); }
function fillHexOf(cell){ const s=cell.s; if(!s||s.patternType!=='solid')return null;
  return rgbHex(s.fgColor&&s.fgColor.rgb); }
function xlsxFmtOf(cell){
  if(cell.t!=='n') return null;
  const z=cell.z; if(!z||typeof z!=='string'||z==='General') return null;
  try{ if(window.XLSX&&XLSX.SSF&&XLSX.SSF.is_date&&XLSX.SSF.is_date(z)) return 'date'; }catch(_){}
  if(z.indexOf('%')>=0) return 'pct';
  if(/[¥￥$€£]/.test(z)) return 'yen';
  if(/0\.0/.test(z)) return 'dec2';
  if(z.indexOf('#,##0')>=0) return 'num';
  return null;
}
async function inflateRaw(bytes){
  const ds=new DecompressionStream('deflate-raw');
  const ab=await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(ab);
}
async function unzipEntries(buf,want){
  const u=new Uint8Array(buf);
  const dv=new DataView(u.buffer,u.byteOffset,u.byteLength);
  let eo=-1;
  for(let i=u.length-22;i>=0&&i>u.length-22-65536;i--){ if(dv.getUint32(i,true)===0x06054b50){ eo=i; break; } }
  if(eo<0) return {};
  const cnt=dv.getUint16(eo+10,true); let off=dv.getUint32(eo+16,true);
  const out={},pend=[];
  for(let k=0;k<cnt;k++){
    if(off+46>u.length||dv.getUint32(off,true)!==0x02014b50) break;
    const method=dv.getUint16(off+10,true);
    const csize=dv.getUint32(off+20,true);
    const fnl=dv.getUint16(off+28,true), efl=dv.getUint16(off+30,true), cml=dv.getUint16(off+32,true);
    const lho=dv.getUint32(off+42,true);
    const name=new TextDecoder().decode(u.subarray(off+46,off+46+fnl));
    off+=46+fnl+efl+cml;
    if(!want(name)) continue;
    const lfnl=dv.getUint16(lho+26,true), lefl=dv.getUint16(lho+28,true);
    const ds=lho+30+lfnl+lefl, data=u.subarray(ds,ds+csize);
    if(method===0) out[name]=data.slice();
    else if(method===8) pend.push(inflateRaw(data).then(r=>{ out[name]=r; }));
  }
  await Promise.all(pend);
  return out;
}
let themeColors=[];
function readTheme(xml){ const d=new DOMParser().parseFromString(xml,'application/xml'), o={}; for(const k of ['dk1','lt1','dk2','lt2','accent1','accent2','accent3','accent4','accent5','accent6']){ const e=d.getElementsByTagNameNS('*',k)[0], c=e&&e.firstElementChild; o[k]=c? rgbHex(c.getAttribute('lastClr')||c.getAttribute('val')) : null; }
  return [o.lt1,o.dk1,o.lt2,o.dk2,o.accent1,o.accent2,o.accent3,o.accent4,o.accent5,o.accent6]; }
function colorAttrHex(el){ if(!el||!el.getAttribute) return null; const d=rgbHex(el.getAttribute('rgb')); if(d) return d; const t=el.getAttribute('theme'); if(t==null||!themeColors[+t]) return null;   // Excelの色はテーマ番号＋濃淡で入っていることが多い
  const k=+(el.getAttribute('tint')||0), h=themeColors[+t]; return '#'+[1,3,5].map(i=>{ const v=parseInt(h.slice(i,i+2),16); return Math.round(k<0? v*(1+k) : v+(255-v)*k).toString(16).padStart(2,'0'); }).join('').toUpperCase(); }
function parseStylesXml(xml){
  const d=new DOMParser().parseFromString(xml,'application/xml');
  const first=t=>d.getElementsByTagName(t)[0];
  const numFmts={}; const nfp=first('numFmts');
  if(nfp) for(const n of nfp.getElementsByTagName('numFmt')) numFmts[n.getAttribute('numFmtId')]=n.getAttribute('formatCode');
  const fonts=[]; const fp=first('fonts');
  if(fp) for(const f of fp.getElementsByTagName('font')){
    const b=f.getElementsByTagName('b')[0];
    const bold=!!b&&b.getAttribute('val')!=='0'&&b.getAttribute('val')!=='false';
    fonts.push({bold,color:colorAttrHex(f.getElementsByTagName('color')[0])});
  }
  const fills=[]; const fl=first('fills');
  if(fl) for(const f of fl.getElementsByTagName('fill')){
    const pf=f.getElementsByTagName('patternFill')[0];
    const solid=pf&&pf.getAttribute('patternType')==='solid';
    fills.push({color: solid? colorAttrHex(pf.getElementsByTagName('fgColor')[0]) : null});
  }
  const xfs=[]; const cx=first('cellXfs');
  if(cx) for(const x of cx.getElementsByTagName('xf')){
    const al=x.getElementsByTagName('alignment')[0];
    xfs.push({numFmtId:x.getAttribute('numFmtId'),fontId:+x.getAttribute('fontId')||0,
      fillId:+x.getAttribute('fillId')||0,align:al?al.getAttribute('horizontal'):null,wrap:!!al&&/^(1|true)$/.test(al.getAttribute('wrapText')||'')});
  }
  return {numFmts,fonts,fills,xfs};
}
function sheetFileOrder(wbXml,relsXml,files){
  const order=[];
  if(wbXml&&relsXml){
    const rd=new DOMParser().parseFromString(relsXml,'application/xml');
    const rel={}; for(const r of rd.getElementsByTagName('Relationship')) rel[r.getAttribute('Id')]=r.getAttribute('Target');
    const wd=new DOMParser().parseFromString(wbXml,'application/xml');
    for(const s of wd.getElementsByTagName('sheet')){
      const rid=s.getAttribute('r:id')||s.getAttribute('id'); let tgt=rel[rid]; if(!tgt)continue;
      if(tgt[0]==='/') tgt=tgt.slice(1); else tgt='xl/'+tgt.replace(/^\.\//,'');
      tgt=tgt.replace(/^xl\/xl\//,'xl/');
      order.push(tgt);
    }
  }
  if(!order.length) return Object.keys(files).filter(k=>/^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a,b)=>(+a.match(/\d+/)[0])-(+b.match(/\d+/)[0]));
  return order;
}
function applyStylesToSheet(sh,xml,styles){
  const d=new DOMParser().parseFromString(xml,'application/xml');
  const cells=d.getElementsByTagName('c'); let n=0;
  for(const c of cells){
    const ref=c.getAttribute('r'); if(!ref) continue;
    const sIdx=c.getAttribute('s'); if(sIdx==null) continue;
    const xf=styles.xfs[+sIdx]; if(!xf) continue;
    let cl=sh.cells[ref]; if(!cl){ const fx=styles.fills[xf.fillId]; if(!fx||!fx.color||fx.color==='#FFFFFF'||!parseAddr(ref)||parseAddr(ref).r>=sh.rows||parseAddr(ref).c>=sh.cols) continue; cl=sh.cells[ref]={}; }   // 空のセルは塗りだけ
    const font=styles.fonts[xf.fontId];
    if(font){ if(font.bold&&!cl.bold){ cl.bold=1; n++; } if(font.color&&font.color!=='#000000'&&!cl.color){ cl.color=font.color; n++; } }
    const fill=styles.fills[xf.fillId];
    if(fill&&fill.color&&!cl.bg){ cl.bg=fill.color; n++; }
    if(xf.wrap&&!cl.wrap){ cl.wrap=1; n++; }
    if(xf.align){ const m={left:'l',center:'c',right:'r'}[xf.align]; if(m&&!cl.align){ cl.align=m; n++; } }
  }
  const pane=d.getElementsByTagNameNS('*','pane')[0]; if(pane&&/^frozen/.test(pane.getAttribute('state')||'')&&!sh.freeze){ sh.freeze={r:+pane.getAttribute('ySplit')||0,c:+pane.getAttribute('xSplit')||0}; n++; }
  for(const v of d.getElementsByTagNameNS('*','dataValidation')){ const f=v.getElementsByTagNameNS('*','formula1')[0], m=f&&/^"(.*)"$/.exec(f.textContent); if(v.getAttribute('type')!=='list'||!m) continue; const opts=m[1].split(',').map(x=>x.trim()).filter(Boolean); let k=0; for(const q of (v.getAttribute('sqref')||'').split(/\s+/)){ const [a,b]=q.split(':'); if(!parseAddr(a)) continue; for(const x of rangeAddrs(a,b&&parseAddr(b)?b:a)){ if(++k>2000||parseAddr(x).r>=sh.rows) break; (sh.cells[x]||(sh.cells[x]={})).opts=opts; n++; } } }
  return n;
}
async function enrichXlsxStyles(buf){
  try{
    if(typeof DecompressionStream==='undefined') return;
    const files=await unzipEntries(buf,n=>n==='xl/styles.xml'||/^xl\/theme\/theme\d*\.xml$/.test(n)||n==='xl/workbook.xml'
      ||n==='xl/_rels/workbook.xml.rels'||/^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    if(!files['xl/styles.xml']) return;
    const dec=new TextDecoder('utf-8');
    const th=Object.keys(files).find(k=>/theme/.test(k)); themeColors=th? readTheme(dec.decode(files[th])) : [];
    const styles=parseStylesXml(dec.decode(files['xl/styles.xml']));
    const order=sheetFileOrder(files['xl/workbook.xml']&&dec.decode(files['xl/workbook.xml']),
      files['xl/_rels/workbook.xml.rels']&&dec.decode(files['xl/_rels/workbook.xml.rels']),files);
    let changed=0;
    for(let si=0;si<doc.sheets.length&&si<order.length;si++){
      const x=files[order[si]]; if(!x) continue;
      changed+=applyStylesToSheet(doc.sheets[si],dec.decode(x),styles);
    }
    if(lastImport) lastImport.styled=changed;
    if(changed){ recalc(); buildGrid(); }
  }catch(e){ /* 見た目は任意。失敗しても値は入っている */ }
}

// ==== 公開API（検証・Kiro操作用） ====
window.CalcKit={
  get doc(){ return READONLY?JSON.parse(JSON.stringify(doc)):doc; },
  get readonly(){ return READONLY; },
  loadDocument,
  importXlsx(buf,name){ return importXlsxArrayBuffer(name||'book.xlsx',buf); },
  get lastImport(){ return lastImport; },
  setCell(a,v){ return setCellAndRecalc(a.toUpperCase(),v); },
  getRaw(a){ return rawOf(a.toUpperCase()); },
  val(a){ return V(a.toUpperCase()); },
  valOn(sheetName,a){ const i=sheetIdx(sheetName); return i<0? undefined : vals[i+'!'+a.toUpperCase()]; },
  addSheet,switchSheet,renameSheet,deleteSheet,dupSheet,
  sheetNames(){ return doc.sheets.map(s=>s.name); },
  get activeSheet(){ return doc.active; },
  display(a){ return displayOf(a.toUpperCase()); },
  select(a1,a2){ const p=parseAddr(a1.toUpperCase()); cur={r:p.r,c:p.c};
    selA=a2? (()=>{ const q=parseAddr(a2.toUpperCase()); const t={...cur}; cur={r:q.r,c:q.c}; return t; })() : null;
    paintSel(); },
  getSel(){ return selRange(); },
  insertRow,deleteRow,insertCol,deleteCol,undo,redo,
  fill(dir,count,alt){ return performFill(selRange(),dir,count,alt); },
  sort(byCol,asc){ return sortRange(byCol,asc); },
  addFilter(range){ return setFilterRange(range); },
  clearFilter,
  get filter(){ return sheet().filter||null; },
  filterCol(col,values){ // values=表示する値の配列（displayOf基準）／null・undefinedで解除
    const f=sheet().filter; if(!f) return false;
    const c=typeof col==='string'? colIndex(col.toUpperCase()) : col;
    if(values==null) delete f.sel[String(c)]; else f.sel[String(c)]=values.map(String);
    if(usesSubtotal()) recalc();
    refreshCells(); applyFilterView();
    return true;
  },
  filterValues(col){ const c=typeof col==='string'? colIndex(col.toUpperCase()) : col; return colValues(c); },
  visibleRows(){ const f=sheet().filter; if(!f) return null;
    const out=[]; for(let r=f.r+1;r<=f.r2;r++) if(rowVisible(r)) out.push(r+1); return out; },
  align(prop,val){ applyAlign(prop,val); },
  setOpts(list){ setOpts(list); },
  copySel(){ copySel(null); }, pasteText(t){ pasteAt(t); },
  buildCSV,buildSlideHtml,buildChartData,buildPieData,
  buildChartSpec,buildChartSlideHtml,
  kakei:{parse(text){ const rows=parseCSV(text), g=guessColumns(rows); return {columns:g,...kakeiParse(rows,g)}; },add:kakeiAdd,reclass:kakeiReclass},
  decodeText,
  merge(range){ if(READONLY) return false; const q=readRef(range), A=parseAddr(q.cells[0]), B=parseAddr(q.cells[q.cells.length-1]); cur={r:B.r,c:B.c}; selA=A; toggleMerge(); return true; },
  get merges(){ return sheet().merges||[]; },
  freeze(r,c){ if(READONLY) return false; if(r||c) sheet().freeze={r:r||0,c:c||0}; else delete sheet().freeze; applyFreeze(); markDirty(); return true; },
  inputsOf(target){ return goalInputs(target).map(publicLever); },
  goalSeek,
  compare:compareSets,
  audit(){ return audit().map(x=>({kind:AU_KIND[x.kind],cell:pkey(x.si,x.a),label:cellLabel(x.si,x.a),message:x.msg,why:AU_WHY[x.kind],...(x.fix?{suggested:x.fix.map(f=>({cell:f[0],value:f[1]}))}:{})})); },
  fixAll(kind){ const l=audit().filter(x=>(!kind||x.kind===kind)&&x.fix); applyFixes(l); return l.length; },
  unbury(i){ const l=audit().filter(x=>x.bury); if(!l[i||0]) return false; applyFixes([l[i||0]]); return true; },
  changes(){ return changes().map(x=>({cell:x.k,old:x.old,now:x.now})); },
  accept(ks){ pushUndo(); accept(ks||changes().map(x=>x.k)); commit(); },reject(ks){ pushUndo(); reject(ks||changes().map(x=>x.k)); commit(); },
  check:toggleCheck,
  plans:{open:toggleTry,get data(){ return plansOf(); },add(name,set){ const o=expandSet(set||{}); pushUndo(); if(!addPlan(name)) return false; const b=doc.plans.list[0].set; for(const k in o){ if(!(k in b)) b[k]=getRaw(k); putRaw(k,o[k]); } commit(); drawTry(); return true; },use(i){ pushUndo(); usePlan(i); commit(); drawTry(); },drop(i){ pushUndo(); dropPlan(i); commit(); drawTry(); },compare:comparePlans},
  get functions(){ return [...CK_FUNCS].sort(); },
  loadTemplate,usedRange,
  addCondRule,removeCondRule,clearCondRules,
  get condRules(){ return sheet().condfmt||[]; },
  condStyle(a){ const u=a.toUpperCase(); const p=parseAddr(u); return p? cfStyleAt(u,p.r,p.c,V(u)) : null; },
  createPivot,refreshPivot,
  get pivotMeta(){ return sheet().pivot||null; },
  importXlsxAsync(buf,name){ const ok=importXlsxArrayBuffer(name||'book.xlsx',buf,true);
    return ok? enrichXlsxStyles(buf).then(()=>lastImport) : Promise.resolve(false); },
  setName(n){ if(READONLY)return false; setName(n); markDirty(); },
  recalcAll(){ astCache.clear(); recalc(); refreshCells(); }
};

// ==== SlideKit往復（「＋表(CalcKit)」から開かれた時だけ青ボタンを出す） ====
function toast(msg){
  const n=document.createElement('div');
  n.textContent=msg;
  n.style.cssText='position:fixed;bottom:48px;left:50%;transform:translateX(-50%);background:rgba(22,42,66,.95);color:#fff;padding:10px 22px;border-radius:8px;font-size:14px;z-index:9999';
  document.body.appendChild(n); setTimeout(()=>n.remove(),3500);
}
function initSlideKitReturn(){
  let ret=null;
  try{
    const r=JSON.parse(localStorage.getItem('skCalcReturn')||'null');
    // 30分。デッキ側がスライドを受け取るたびに ts を更新して延命する（放置すれば消えて
    // ボタンが出なくなる＝古いデッキ宛に飛ぶ事故を防ぐ。2026-08-21修正）
    if(r&&r.deck&&Date.now()-r.ts<30*60*1000) ret=r;
  }catch(e){}
  if(!ret) return;
  const hdr=document.querySelector('header'); if(!hdr) return;
  const btn=document.createElement('button');
  btn.className='hbtn'; btn.id='bslidekit';
  btn.textContent='スライドへ追加';
  btn.title='選択範囲（単一セルならカーソル周辺の塊）を表のスライド1枚にしてデッキへ挿入';
  btn.style.cssText='background:#2b6cb0;color:#fff;border-color:#2b6cb0';
  hdr.appendChild(btn);
  function send(html){
    const doc2=new DOMParser().parseFromString(html,'text/html');
    const sl=doc2.querySelector('.slide');
    if(!sl) throw new Error('slide生成失敗');
    localStorage.setItem('skCalcSlide',JSON.stringify({deck:ret.deck,html:sl.outerHTML,ts:Date.now()}));
    toast('デッキに追加した。SlideKitのタブへ戻って確認');
  }
  btn.addEventListener('click',()=>{
    openModal(`<h3>スライドへ追加</h3>
      <label>形式</label>
      <select id="sk-kind">
        <option value="table">表（PPTXでも編集できるネイティブの表）</option>
      </select>
      <div class="note">対象は選択範囲（単一セルならカーソル周辺のデータ塊）。
      PPTXでも表を編集できます。</div>
      <div class="modal-btns"><button class="m-cancel" id="m-cancel">キャンセル</button>
      <button class="m-save" id="m-go">追加</button></div>`);
    $('m-go').onclick=()=>{
      try{
        send(buildSlideHtml());
        closeModal();
      }catch(e){ toast('受け渡し失敗: '+e.message); }
    };
  });
}

// ==== 起動 ====
function init(){
  if(!READONLY){
    const saved=localStorage.getItem(STORAGE_KEY);
    if(saved){ try{ const d=JSON.parse(saved); if(d&&(d.cells||d.sheets)){doc=normalizeDoc(d);restoredDocument=true;} }catch(_){ doc=null; } }
  }
  if(!doc) doc=READONLY?newDoc('読み込み待ち',20,10):tmplPL();
  recalc(); buildGrid(); setName(doc.name);
  READONLY?wireReadonlyEvents():wireEvents();
  wireFilter();
  paintSel(); if(!READONLY&&!REVIEW&&restoredDocument&&changes().length) toggleCheck(true,'chg'); applyReadonlyUi(); applyReviewUi(); initSlideKitReturn(); initExternalBridge();
}
init();
})();
