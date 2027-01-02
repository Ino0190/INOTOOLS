// 書き出す SVG の図形に、元の図形の番号（data-bk-pid）を付ける（2026-12-19）
// SlideKit の「絵の色」で、クリックした図形（ピクトグラムなら1人分）の色だけを変え、作業データ（<metadata id="bezierkit">）も同じ図形を直すため。
// 画面（#art・#overlay）に描く時は付けない。index.html の drawPath は触らず、包むだけ。
(function(){
'use strict';
if(typeof drawPath!=='function')return;
const __drawPath=drawPath;
drawPath=function(path,parent,klass){
  const e=__drawPath.apply(this,arguments);
  try{if(klass===''&&e&&e.setAttribute&&path&&path.id!=null&&parent&&parent.id!=='art'&&parent.id!=='overlay'&&!(parent.closest&&parent.closest('#art,#overlay')))e.setAttribute('data-bk-pid',path.id);}catch(_){}
  return e;};
})();
