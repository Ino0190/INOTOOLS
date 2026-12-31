'use strict';

// The title card is an ordinary animated SVG, also included in saved projects.
function jazzPoster(rollingSea=false) {
  const paper='#fff0cf', ink='#143747', coral='#f36e44';
  const tau=2*Math.PI;
  const rounded=n=>Math.round(n*100)/100;
  function track(attribute,seconds,steps,sample) {
    const values=Array.from({length:steps+1},(_,i)=>sample((i%steps)/steps));
    return '<animate attributeName="'+attribute+'" dur="'+seconds+'s" repeatCount="indefinite" values="'+values.join(';')+'"/>';
  }

  // Sample both height and slope so that adjoining cubic segments share a tangent.
  function wave(line,phase) {
    const deep=line/8, nodes=[];
    if(rollingSea)phase-=line*.014;
    for(let x=0;x<=1280;x+=160) {
      const a=tau*(x/1320-phase+.12-line*.009), b=tau*(x/800+phase-.09+line*.014);
      const swell=49-28*deep, ripple=rollingSea?11-7*deep:17-8*deep;
      nodes.push({x,y:456+line*(rollingSea?21.5:24)+swell*Math.sin(a)+ripple*Math.sin(b),
        slope:swell*tau/1320*Math.cos(a)+ripple*tau/800*Math.cos(b)});
    }
    let path='M0 '+rounded(nodes[0].y);
    for(let i=1;i<nodes.length;i++) {
      const l=nodes[i-1], r=nodes[i], d=(r.x-l.x)/3;
      path+=' C'+rounded(l.x+d)+' '+rounded(l.y+l.slope*d)+' '+rounded(r.x-d)+' '+rounded(r.y-r.slope*d)+' '+r.x+' '+rounded(r.y);
    }
    return line===0?path+' V660 H0 Z':path;
  }
  const waves=Array.from({length:9},(_,line)=>{
    const shape=t=>wave(line,t);
    const paint=line?'fill="none" stroke="'+paper+'" stroke-opacity=".83" stroke-width="2"':'fill="'+ink+'"';
    return '<path aria-label="'+(line?'波の線 '+line:'波の輪郭')+'" '+paint+' d="'+shape(0)+'">'+track('d',5,30,shape)+'</path>';
  }).join('');
  const stripes=Array.from({length:12},(_,i)=>{
    const y=t=>rounded(252+17*i+6*Math.sin(tau*(t-i/12)));
    const height=t=>rounded(4+2.8*Math.cos(tau*(t-i/12)));
    return '<rect x="690" y="'+y(0)+'" width="550" height="'+height(0)+'">'+track('y',1.25,12,y)+track('height',1.25,12,height)+'</rect>';
  }).join('');
  const rise=t=>rounded(16*Math.sin(tau*t));
  const sun='<g aria-label="太陽"><g><animateTransform attributeName="transform" type="translate" dur="3s" repeatCount="indefinite" values="'+
    Array.from({length:25},(_,i)=>'0 '+rise((i%24)/24)).join(';')+'"/><circle cx="955" cy="260" r="240" fill="'+coral+'"/>'+
    '<g aria-label="太陽の横縞" fill="'+paper+'" clip-path="url(#disc)">'+stripes+'</g></g></g>';
  const lettering='<g aria-label="タイトル" fill="'+ink+'" font-family="Helvetica Neue,Arial,sans-serif" font-size="174" font-weight="900">'+
    '<text x="14" y="143" textLength="517" lengthAdjust="spacingAndGlyphs">SHONAN</text>'+
    '<text x="14" y="313" textLength="362" lengthAdjust="spacingAndGlyphs">JAZZ</text></g>';
  const footer='<g aria-label="フッター"><rect y="654" width="1280" height="66" fill="'+paper+'"/>'+
    '<g fill="'+ink+'" font-family="Arial,sans-serif" font-size="36" font-weight="700">'+
    '<text x="18" y="699" textLength="275" lengthAdjust="spacingAndGlyphs">SEASIDE SESSIONS</text>'+
    '<text x="908" y="699" textLength="238" lengthAdjust="spacingAndGlyphs">LIVE BY THE SEA</text></g></g>';
  const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" data-moviekit-duration="15">'+
    '<title>SHONAN JAZZ</title><defs><clipPath id="disc"><circle cx="955" cy="260" r="240"/></clipPath></defs>'+
    '<rect aria-label="背景" width="1280" height="720" fill="'+paper+'"/>'+lettering+sun+
    '<g aria-label="海">'+waves+'</g>'+footer+'</svg>';
  return new File([svg],'SHONAN JAZZ.svg',{type:'image/svg+xml'});
}

async function crossingPoster(file,variant='single'){
  const svg=svgDocument(await file.text());
  const sea=svg.querySelector('[aria-label="海"]'),swell=variant==='sea';
  svg.querySelectorAll('animate,animateTransform').forEach(el=>{
    if(!swell||!sea.contains(el))el.remove();
  });
  if(swell){
    sea.setAttribute('data-moviekit-swell','');
    sea.setAttribute('data-moviekit-wave-mode','parallel');
    // The strokes meet the moving waterline, including when a crest overtakes it.
    sea.firstElementChild.id='water-surface';
    const ns=svg.namespaceURI,doc=svg.ownerDocument;
    const clip=doc.createElementNS(ns,'clipPath'),use=doc.createElementNS(ns,'use');
    clip.id='inside-water';use.setAttribute('href','#water-surface');clip.append(use);
    svg.querySelector('defs').append(clip);
    for(const stroke of sea.querySelectorAll('path[stroke]'))stroke.setAttribute('clip-path','url(#inside-water)');
  }
  const parts=svgParts(svg),line=svg.querySelector('[aria-label="波の線 4"]');
  line.setAttribute('stroke','#ffc36b');line.setAttribute('stroke-width','4');line.setAttribute('stroke-opacity','1');
  weaveCurves(parts,[line],100,5);
  if(variant!=='single'){
    for(const [index,color,strength,period] of [[2,'#75e1d2',85,2.5],[6,'#ff967e',75,1.25]]){
      const stroke=svg.querySelector('[aria-label="波の線 '+index+'"]');
      stroke.setAttribute('stroke',color);stroke.setAttribute('stroke-width','4');stroke.setAttribute('stroke-opacity','1');
      weaveCurves(parts,[stroke],strength,period);
    }
  }
  const xml=new XMLSerializer().serializeToString(svg);
  const name=swell?'うねる海':variant==='single'?'波線の追い越し':'3本の波線';
  return new File([xml],'SHONAN JAZZ - '+name+'.svg',{type:'image/svg+xml'});
}
